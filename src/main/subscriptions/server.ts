import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { SubscriptionId } from '@shared/ipc'
import { CliError, MODEL_NAME, SUBSCRIPTION_IDS, type Answer, type ChatTurn } from './cli'
import { openApiSpec, swaggerPage } from './openapi'

/**
 * The local OpenAI-compatible API: GET /v1/models and POST /v1/chat/completions on 127.0.0.1, each
 * request answered by a subscription's command-line tool. A model is "<subscription>/<model>"
 * ("claude/sonnet", "codex/gpt-…", "gemini/pro") or just "<subscription>" for the tool's default.
 * Every request needs the app's key as a bearer token, since any local user can reach the port.
 */

const MAX_BODY = 4 * 1024 * 1024
/** One tool process per request; more wait their turn instead of starting dozens of them. */
const MAX_PARALLEL = 4

export type AnswerFn = (id: SubscriptionId, model: string, messages: ChatTurn[], onDelta: (text: string) => void,
  signal: AbortSignal) => Promise<Answer>

export interface ServerDeps {
  key: () => string
  answer: AnswerFn
  /** Model ids per subscription for /v1/models, e.g. "claude/sonnet". */
  models: () => Promise<{ id: string; owner: SubscriptionId }[]>
  /** App version, shown in the OpenAPI description. */
  version?: string
}

export const newKey = (): string => `adp-${randomBytes(24).toString('base64url')}`

/** Subscription and model of an API model id; null when it names no subscription. */
export function parseModel(model: string): { id: SubscriptionId; model: string } | null {
  const [head, ...rest] = model.split('/')
  const id = SUBSCRIPTION_IDS.find((s) => s === head)
  const name = rest.join('/')
  return id && (!name || MODEL_NAME.test(name)) ? { id, model: name } : null
}

type Part = { type?: string; text?: string }
interface ChatBody {
  model?: unknown
  messages?: unknown
  stream?: unknown
  stream_options?: { include_usage?: boolean }
  tools?: unknown
}

/** The conversation of a chat completions request, or why it cannot be answered. */
export function readMessages(body: ChatBody): ChatTurn[] | string {
  if (!Array.isArray(body.messages) || !body.messages.length) return 'messages must be a non-empty array'
  if (Array.isArray(body.tools) && body.tools.length) return 'tools (function calling) are not supported: the subscription tools answer with text only'
  const turns: ChatTurn[] = []
  for (const m of body.messages as { role?: unknown; content?: unknown }[]) {
    const role = m?.role
    if (role === 'tool' || role === 'function') return 'tool messages are not supported'
    if (role !== 'system' && role !== 'developer' && role !== 'user' && role !== 'assistant') return `unknown role ${String(role)}`
    let content = ''
    if (typeof m.content === 'string') content = m.content
    else if (Array.isArray(m.content)) {
      const parts = m.content as Part[]
      if (parts.some((p) => p?.type !== 'text')) return 'only text content is supported'
      content = parts.map((p) => p.text ?? '').join('')
    } else if (m.content != null) return 'message content must be a string or an array of text parts'
    turns.push({ role, content })
  }
  if (!turns.some((t) => t.role === 'user' && t.content)) return 'messages need at least one user message with text'
  return turns
}

function keyMatches(header: string | undefined, key: string): boolean {
  const given = Buffer.from((header ?? '').replace(/^Bearer\s+/i, ''))
  const wanted = Buffer.from(key)
  return given.length === wanted.length && timingSafeEqual(given, wanted)
}

/** The Host header names this computer: 127.0.0.1, localhost or [::1], on the port we listen on. */
export function hostAllowed(host: string | undefined, port: number | null): boolean {
  if (!host || port === null) return false
  return ['127.0.0.1', 'localhost', '[::1]'].some((name) => host.toLowerCase() === `${name}:${port}`)
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

const apiError = (res: ServerResponse, status: number, message: string, type = 'invalid_request_error', code: string | null = null): void =>
  sendJson(res, status, { error: { message, type, code } })

function statusOf(err: unknown): { status: number; type: string; code: string | null } {
  if (err instanceof CliError) {
    if (err.kind === 'limit') return { status: 429, type: 'rate_limit_error', code: 'subscription_limit' }
    if (err.kind === 'login') return { status: 401, type: 'authentication_error', code: 'not_logged_in' }
    if (err.kind === 'missing') return { status: 503, type: 'server_error', code: 'tool_not_installed' }
    if (err.kind === 'timeout') return { status: 504, type: 'server_error', code: 'timeout' }
  }
  return { status: 502, type: 'server_error', code: null }
}

async function readBody(req: IncomingMessage): Promise<string> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY) throw new Error('request body is too large')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export class ApiServer extends EventEmitter {
  private server: Server | null = null
  private waiting: (() => void)[] = []
  active = 0
  served = 0
  lastError: string | null = null

  constructor(private readonly deps: ServerDeps) {
    super()
  }

  /** The port actually listened on (useful with port 0). */
  get port(): number | null {
    const address = this.server?.address()
    return address && typeof address === 'object' ? address.port : null
  }

  get listening(): boolean {
    return this.server?.listening ?? false
  }

  /** Listens on 127.0.0.1:port; rejects when the port is taken. */
  async start(port: number): Promise<void> {
    await this.stop()
    const server = createServer((req, res) => void this.handle(req, res))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    this.server = server
    this.emit('change')
  }

  async stop(): Promise<void> {
    const server = this.server
    if (!server) return
    this.server = null
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    this.emit('change')
  }

  private async turn(): Promise<void> {
    if (this.active < MAX_PARALLEL) { this.active++; return }
    await new Promise<void>((resolve) => this.waiting.push(resolve))
    this.active++
  }

  private release(): void {
    this.active--
    this.waiting.shift()?.()
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0].replace(/\/+$/, '')
    // A web page can point its own host name at 127.0.0.1 (DNS rebinding) and then read answers as same-origin;
    // only requests addressed to this computer by name or address are served.
    if (!hostAllowed(req.headers.host, this.port)) return apiError(res, 421, 'Requests must be addressed to 127.0.0.1 or localhost', 'invalid_request_error', 'wrong_host')
    const authorized = keyMatches(req.headers.authorization, this.deps.key())
    // The description and its page hold no secrets: open without the key, so a browser can show them.
    if (req.method === 'GET' && (path === '' || path === '/docs')) {
      const page = swaggerPage('/openapi.json')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(page) })
      return void res.end(page)
    }
    if (req.method === 'GET' && (path === '/openapi.json' || path === '/v1/openapi.json')) {
      // Which subscriptions are logged in is not for callers without the key; they get the static examples.
      const models = authorized ? await this.deps.models().catch(() => []) : []
      return sendJson(res, 200, openApiSpec(`http://127.0.0.1:${this.port}/v1`, this.deps.version ?? '0.0.0', models.map((m) => m.id)))
    }
    if (!authorized) {
      return apiError(res, 401, 'Missing or wrong API key: send the key from the API tab as "Authorization: Bearer <key>"', 'authentication_error', 'invalid_api_key')
    }
    try {
      if (req.method === 'GET' && path === '/v1/models') {
        const models = await this.deps.models()
        return sendJson(res, 200, { object: 'list', data: models.map((m) => ({ id: m.id, object: 'model', created: 0, owned_by: m.owner })) })
      }
      if (req.method === 'POST' && path === '/v1/chat/completions') return await this.chat(req, res)
      apiError(res, 404, `No route for ${req.method} ${path}`, 'invalid_request_error', 'not_found')
    } catch (err) {
      if (!res.headersSent) apiError(res, 400, (err as Error).message)
      else res.end()
    }
  }

  private async chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: ChatBody
    try {
      body = JSON.parse(await readBody(req)) as ChatBody
    } catch (err) {
      return apiError(res, 400, err instanceof SyntaxError ? 'body is not valid JSON' : (err as Error).message)
    }
    const target = typeof body.model === 'string' ? parseModel(body.model) : null
    if (!target) return apiError(res, 404, `Unknown model ${String(body.model)}: use one from GET /v1/models, e.g. claude/sonnet`, 'invalid_request_error', 'model_not_found')
    const messages = readMessages(body)
    if (typeof messages === 'string') return apiError(res, 400, messages)

    const id = `chatcmpl-${randomUUID()}`
    const created = Math.floor(Date.now() / 1000)
    const model = body.model as string
    const controller = new AbortController()
    // The caller went away: stop the tool instead of letting it answer nobody.
    res.on('close', () => { if (!res.writableFinished) controller.abort() })
    const stream = body.stream === true
    const chunk = (delta: object, finish: string | null, usage?: object): string =>
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`

    await this.turn()
    this.emit('change')
    let started = false
    try {
      const answer = await this.deps.answer(target.id, target.model, messages, (text) => {
        if (!stream) return
        if (!started) {
          started = true
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
          res.write(chunk({ role: 'assistant', content: '' }, null))
        }
        res.write(chunk({ content: text }, null))
      }, controller.signal)
      const usage = { prompt_tokens: answer.usage.inputTokens, completion_tokens: answer.usage.outputTokens,
        total_tokens: answer.usage.inputTokens + answer.usage.outputTokens }
      this.served++
      this.lastError = null
      if (stream) {
        if (!started) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
          res.write(chunk({ role: 'assistant', content: '' }, null))
        }
        res.write(chunk({}, answer.finish))
        if (body.stream_options?.include_usage) res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage })}\n\n`)
        res.end('data: [DONE]\n\n')
      } else {
        sendJson(res, 200, {
          id, object: 'chat.completion', created, model,
          choices: [{ index: 0, message: { role: 'assistant', content: answer.text }, finish_reason: answer.finish }],
          usage
        })
      }
    } catch (err) {
      if (controller.signal.aborted) return
      const message = (err as Error).message
      this.lastError = message
      const { status, type, code } = statusOf(err)
      if (!started) apiError(res, status, message, type, code)
      else res.end(`data: ${JSON.stringify({ error: { message, type, code } })}\n\n`)
    } finally {
      this.release()
      this.emit('change')
    }
  }
}
