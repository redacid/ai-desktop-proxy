import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { ApiRequestEntry, SubscriptionId } from '@shared/ipc'
import { CliError, MODEL_NAME, SUBSCRIPTION_IDS, type Answer, type ChatImage, type ChatTurn } from './cli'
import { ToolBridge, callerFolder, type ClientTool, type ToolResult } from './bridge'
import { anthropicWriter, countTokens, readAnthropic } from './anthropic'
import { forwardAnthropic, NATIVE_GATEWAY_KEY_HEADER, type AnthropicAuth } from './anthropic-upstream'
import { openApiSpec, swaggerPage } from './openapi'
import { clip, noteRoute, RequestLog } from './requestlog'
import { readResponses, responsesWriter } from './responses'
import { FUNCTION_NAME, readImage, sendJson, startStream, type Part, type Writer } from './wire'
import { SPEECH_FORMATS, SPEECH_TYPES, type SpeakOptions, type SpeechFormat } from './piper'
import type { Vault } from './vault'
import { formatTranscript, RESPONSE_FORMATS, type ResponseFormat, type TranscribeOptions, type Transcript, type WhisperConfig } from './whisper'

export { readImage }

/**
 * The local OpenAI-compatible API: GET /v1/models and POST /v1/chat/completions on 127.0.0.1, each
 * request answered by a subscription's command-line tool. Coding agents get the formats they speak too:
 * POST /v1/messages (Anthropic, for Claude Code and agents built on it) and POST /v1/responses (OpenAI
 * Responses, for Codex). A model is "<subscription>/<model>"
 * ("claude/sonnet", "codex/gpt-…", "gemini/pro") or just "<subscription>" for the tool's default.
 * Every request needs the app's key as a bearer token, since any local user can reach the port.
 */

/** Room for a few images as base64 data URLs. */
const MAX_BODY = 32 * 1024 * 1024
/** Bound active tool runs and native Anthropic requests. */
const MAX_PARALLEL = 4

/** Answers with the tool; `mcpUrl` is the bridge's MCP server with the caller's functions, for requests with `tools`. */
export type AnswerFn = (id: SubscriptionId, model: string, messages: ChatTurn[], onDelta: (text: string) => void,
  signal: AbortSignal, mcpUrl?: string) => Promise<Answer>

export interface ServerDeps {
  /** Optional gateway-owned key for IDE agents with one credential field. */
  anthropicApiKey?: string
  key: () => string
  answer: AnswerFn
  /** Model ids per subscription for /v1/models, e.g. "claude/sonnet". */
  models: () => Promise<{ id: string; owner: SubscriptionId }[]>
  /** App version, shown in the OpenAPI description. */
  version?: string
  /**
   * Extra host names accepted in the Host header, with any port: the names an ingress or a cluster Service
   * gives the API in a container. Empty on the desktop, where only this computer's names are served.
   */
  allowedHosts?: string[]
  /** How long a function-calling session waits for its caller (tests shorten it). */
  bridgeIdleMs?: number
  /** Which engine answers speech requests as set on the API tab, or null while audio is off. */
  transcription?: () => AudioRoute | null
  transcribe?: (config: WhisperConfig, audio: Buffer, filename: string, opts: TranscribeOptions) => Promise<Transcript>
  speak?: (voice: string, text: string, opts: SpeakOptions) => Promise<Buffer>
  /** The agents' vault, or null while it is off. */
  vault?: () => Pick<Vault, 'key' | 'mcp'> | null
}

/** Speech requests go to the local Whisper or to VoiceStudioRed's OpenAI-compatible API. */
export type AudioRoute = ({ engine: 'whisper'; voice: string } & WhisperConfig) | { engine: 'voicestudio'; url: string; key: string; language: string }

/** How long a forwarded speech request may take (a long recording, or speech from a slow engine). */
const VOICESTUDIO_TIMEOUT_MS = 30 * 60_000

export const newKey = (): string => `adp-${randomBytes(24).toString('base64url')}`

/** Which subscription answers a provider's own model name, for agents that send those ("claude-sonnet-4-6", "gpt-5.5"). */
const FAMILIES: [RegExp, SubscriptionId][] = [[/^claude-/i, 'claude'], [/^(gpt-|o\d|codex-)/i, 'codex'], [/^gemini-/i, 'gemini']]

/**
 * Subscription and model of an API model id ("claude/sonnet", "codex"), or of a provider's own model name;
 * null when it names no subscription. A context-size suffix like "[1m]" is dropped.
 */
export function parseModel(model: string): { id: SubscriptionId; model: string } | null {
  const [head, ...rest] = model.split('/')
  const id = SUBSCRIPTION_IDS.find((s) => s === head)
  const name = rest.join('/')
  if (id) return !name || MODEL_NAME.test(name) ? { id, model: name } : null
  const bare = model.replace(/\[[^\]]*\]$/, '')
  const family = FAMILIES.find(([re]) => re.test(bare))
  return family && MODEL_NAME.test(bare) ? { id: family[1], model: bare } : null
}


/** Subscriptions whose tool can take images. */
export const IMAGE_INPUT: SubscriptionId[] = ['claude', 'codex']

interface ChatBody {
  model?: unknown
  messages?: unknown
  stream?: unknown
  stream_options?: { include_usage?: boolean }
  tools?: unknown
  tool_choice?: unknown
}

/** Subscriptions whose tool can call the caller's functions (through the bridge). */
export const FUNCTION_CALLING: SubscriptionId[] = ['claude', 'codex']

/** The functions the caller offers, or why they cannot be used. `tool_choice: "none"` offers none. */
export function readTools(body: ChatBody): ClientTool[] | string {
  if (body.tools === undefined || body.tools === null || body.tool_choice === 'none') return []
  if (!Array.isArray(body.tools)) return 'tools must be an array'
  const tools: ClientTool[] = []
  for (const t of body.tools as { type?: unknown; function?: { name?: unknown; description?: unknown; parameters?: unknown } }[]) {
    if (t?.type !== 'function' || !t.function) return 'only tools of type "function" are supported'
    const { name, description, parameters } = t.function
    if (typeof name !== 'string' || !FUNCTION_NAME.test(name)) return `invalid function name ${JSON.stringify(name)}`
    if (tools.some((x) => x.name === name)) return `function ${name} is listed twice`
    const schema = parameters && typeof parameters === 'object' && !Array.isArray(parameters) ? parameters as Record<string, unknown> : {}
    tools.push({ name, description: typeof description === 'string' ? description : '', parameters: { type: 'object', properties: {}, ...schema } })
  }
  return tools
}

/** The tool results the conversation ends with: what the caller brings back after `tool_calls`. */
export function trailingResults(messages: ChatTurn[]): ToolResult[] {
  const results: ToolResult[] = []
  for (let i = messages.length - 1; i >= 0 && messages[i].role === 'tool'; i--) {
    results.unshift({ id: messages[i].toolCallId ?? '', content: messages[i].content })
  }
  return results
}

/** The conversation of a chat completions request, or why it cannot be answered. */
export function readMessages(body: ChatBody): ChatTurn[] | string {
  if (!Array.isArray(body.messages) || !body.messages.length) return 'messages must be a non-empty array'
  const turns: ChatTurn[] = []
  const images: ChatImage[] = []
  for (const m of body.messages as { role?: unknown; content?: unknown; tool_calls?: unknown; tool_call_id?: unknown }[]) {
    const role = m?.role
    if (role !== 'system' && role !== 'developer' && role !== 'user' && role !== 'assistant' && role !== 'tool') return `unknown role ${String(role)}`
    let content = ''
    const turnImages: ChatImage[] = []
    if (typeof m.content === 'string') content = m.content
    else if (Array.isArray(m.content)) {
      // Images stay in place as "[image N]" (numbered across the conversation) and go to the tool alongside the text.
      for (const p of m.content as Part[]) {
        if (p?.type === 'text') content += p.text ?? ''
        else if (p?.type === 'image_url') {
          const image = readImage(p)
          if (typeof image === 'string') return image
          images.push(image)
          turnImages.push(image)
          content += `[image ${images.length}]`
        } else return `content parts of type ${String(p?.type)} are not supported: only text and image_url`
      }
    } else if (m.content != null) return 'message content must be a string or an array of text parts'
    const turn: ChatTurn = { role, content, ...(turnImages.length ? { images: turnImages } : {}) }
    if (role === 'tool') {
      if (typeof m.tool_call_id !== 'string') return 'a tool message needs tool_call_id'
      turn.toolCallId = m.tool_call_id
    }
    if (role === 'assistant' && Array.isArray(m.tool_calls)) {
      turn.toolCalls = (m.tool_calls as { id?: unknown; function?: { name?: unknown; arguments?: unknown } }[]).map((c) => ({
        id: String(c?.id ?? ''),
        name: String(c?.function?.name ?? ''),
        arguments: typeof c?.function?.arguments === 'string' ? c.function.arguments : JSON.stringify(c?.function?.arguments ?? {})
      }))
    }
    turns.push(turn)
  }
  if (!turns.some((t) => t.role === 'user' && t.content)) return 'messages need at least one user message with text'
  return turns
}

/** Native Anthropic requests carry the local key separately from the upstream credential. */
function keyMatches(req: IncomingMessage, key: string, allowsNativeKey: boolean): boolean {
  if (!key) return false
  const nativeKeys = allowsNativeKey ? req.headersDistinct[NATIVE_GATEWAY_KEY_HEADER] : undefined
  if (nativeKeys) return nativeKeys.length === 1 && sameKey(nativeKeys[0], key)
  const header = req.headers.authorization ?? req.headers['x-api-key'] ?? ''
  return typeof header === 'string' && sameKey(header.replace(/^Bearer\s+/i, ''), key)
}

function sameKey(value: string, key: string): boolean {
  const given = Buffer.from(value)
  const wanted = Buffer.from(key)
  return given.length === wanted.length && timingSafeEqual(given, wanted)
}

/**
 * The Host header names this computer (127.0.0.1, localhost or [::1] on the port we listen on), or one of the
 * configured extra names, with or without a port.
 */
export function hostAllowed(host: string | undefined, port: number | null, extra: string[] = []): boolean {
  if (!host || port === null) return false
  const h = host.toLowerCase()
  if (['127.0.0.1', 'localhost', '[::1]'].some((name) => h === `${name}:${port}`)) return true
  const name = h.replace(/:\d+$/, '')
  return extra.some((e) => e.toLowerCase() === name)
}

/** True when the request came by one of the extra names (through an ingress or a Service), not by a local one. */
const viaExtraName = (host: string | undefined, extra: string[]): boolean =>
  !!host && extra.some((e) => e.toLowerCase() === host.toLowerCase().replace(/:\d+$/, ''))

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

/** The log entry of each logged request, by its response. */
const logged = new WeakMap<ServerResponse, ApiRequestEntry>()

/** Keeps what goes back to the caller in the request's log entry, and its status and time when it ends. */
function captureResponse(res: ServerResponse, entry: ApiRequestEntry, started: number): void {
  const keep = (chunk: unknown): void => {
    if (chunk === undefined || chunk === null || typeof chunk === 'function') return
    // Audio (text-to-speech) is not text: the log shows its type and size.
    const type = String(res.getHeader('content-type') ?? '')
    if (/^(audio\/|application\/octet-stream)/.test(type)) {
      entry.responseChars += typeof chunk === 'string' ? Buffer.byteLength(chunk) : (chunk as Uint8Array).length ?? 0
      entry.response = `(${type}, ${entry.responseChars} bytes)`
      return
    }
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk instanceof Uint8Array ? Buffer.from(chunk).toString('utf8') : String(chunk)
    entry.responseChars += text.length
    entry.response = clip(entry.response, text)
  }
  const write = res.write.bind(res) as (...args: unknown[]) => boolean
  const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse
  res.write = ((...args: unknown[]) => { keep(args[0]); return write(...args) }) as typeof res.write
  res.end = ((...args: unknown[]) => { keep(args[0]); return end(...args) }) as typeof res.end
  res.on('close', () => {
    entry.status = res.statusCode
    entry.ms = Date.now() - started
  })
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY) throw new Error('request body is too large')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

export class ApiServer extends EventEmitter {
  private server: Server | null = null
  /** Function calling through the tools' MCP support (bridge.ts). */
  readonly bridge: ToolBridge
  private waiting: (() => void)[] = []
  /** Latest requests for the API tab, while turned on. */
  readonly log = new RequestLog()
  active = 0
  served = 0
  lastError: string | null = null

  constructor(private readonly deps: ServerDeps) {
    super()
    this.bridge = new ToolBridge(() => `http://127.0.0.1:${this.port}`, deps.bridgeIdleMs)
  }

  /** The port actually listened on (useful with port 0). */
  get port(): number | null {
    const address = this.server?.address()
    return address && typeof address === 'object' ? address.port : null
  }

  get listening(): boolean {
    return this.server?.listening ?? false
  }

  /** Listens on host:port (127.0.0.1 unless a container exposes it); rejects when the port is taken. */
  async start(port: number, host = '127.0.0.1'): Promise<void> {
    await this.stop()
    const server = createServer((req, res) => void this.handle(req, res))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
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
    this.bridge.stopAll()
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
    // The API's own requests only: not the docs, and not the bridge's MCP calls from the tools.
    const entry = path.startsWith('/v1/') && path !== '/v1/openapi.json'
      ? this.log.begin(req.method ?? 'GET', path, typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null)
      : null
    if (entry) {
      logged.set(res, entry)
      captureResponse(res, entry, Date.now())
    }
    return this.log.run(entry, () => this.route(req, res, path))
  }

  private async route(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    // A web page can point its own host name at 127.0.0.1 (DNS rebinding) and then read answers as same-origin;
    // only requests addressed to this computer by name or address are served.
    const extra = this.deps.allowedHosts ?? []
    if (!hostAllowed(req.headers.host, this.port, extra)) return apiError(res, 421, 'Requests must be addressed to 127.0.0.1 or localhost', 'invalid_request_error', 'wrong_host')
    const messagesPath = path === '/v1/messages' || path === '/v1/messages/count_tokens'
    const authorized = keyMatches(req, this.deps.key(), messagesPath || path === '/v1/models')
    // The description and its page hold no secrets: open without the key, so a browser can show them.
    if (req.method === 'GET' && (path === '' || path === '/docs')) {
      const page = swaggerPage('/openapi.json')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(page) })
      return void res.end(page)
    }
    if (req.method === 'GET' && (path === '/openapi.json' || path === '/v1/openapi.json')) {
      // Which subscriptions are logged in is not for callers without the key; they get the static examples.
      const models = authorized ? await this.deps.models().catch(() => []) : []
      // Behind an ingress the page's "Try it out" must go back the way the browser came.
      const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'
      const base = viaExtraName(req.headers.host, extra) ? `${proto}://${req.headers.host}/v1` : `http://127.0.0.1:${this.port}/v1`
      return sendJson(res, 200, openApiSpec(base, this.deps.version ?? '0.0.0', models.map((m) => m.id)))
    }
    // The agents' vault has a key of its own: the API key does not open it, nor its key the API.
    if (path === '/mcp/vault') {
      const vault = this.deps.vault?.()
      if (!vault) return apiError(res, 404, "The agents' vault is off", 'invalid_request_error', 'not_found')
      if (!keyMatches(req, vault.key, false)) return apiError(res, 401, 'Missing or wrong vault key', 'authentication_error', 'invalid_api_key')
      return vault.mcp(req, res)
    }
    // The bridge's MCP endpoint for one tool process; its unguessable path is the key.
    if (path.startsWith('/mcp/')) return this.bridge.mcp(path.slice(5), req, res)
    if (!authorized) {
      return apiError(res, 401, 'Missing or wrong API key: send the key from the API tab as "Authorization: Bearer <key>" or in "x-adp-api-key" for native Anthropic requests', 'authentication_error', 'invalid_api_key')
    }
    try {
      if (req.method === 'GET' && path === '/v1/models') {
        if (this.deps.anthropicApiKey && req.headers['anthropic-version'] && !req.headersDistinct[NATIVE_GATEWAY_KEY_HEADER]) {
          return await this.nativeMessages(req, res, path, Buffer.alloc(0), { 'x-api-key': this.deps.anthropicApiKey }, '')
        }
        const models = await this.deps.models()
        // An Anthropic client (JetBrains AIR's Anthropic account, Claude Code's gateway discovery) reads the
        // Models API's shape; every id routes, as parseModel takes "<subscription>/<model>".
        if (req.headers['anthropic-version']) {
          return sendJson(res, 200, {
            data: models.map((m) => ({ type: 'model', id: m.id, display_name: m.id, created_at: '1970-01-01T00:00:00Z' })),
            has_more: false, first_id: models[0]?.id ?? null, last_id: models.at(-1)?.id ?? null
          })
        }
        return sendJson(res, 200, { object: 'list', data: models.map((m) => ({ id: m.id, object: 'model', created: 0, owned_by: m.owner })) })
      }
      if (req.method === 'POST' && path === '/v1/chat/completions') return await this.chat(req, res)
      if (req.method === 'POST' && messagesPath) return await this.messages(req, res, path)
      if (req.method === 'POST' && path === '/v1/responses') return await this.responses(req, res)
      if (req.method === 'POST' && path === '/v1/audio/transcriptions') return await this.transcription(req, res)
      if (req.method === 'POST' && path === '/v1/audio/speech') return await this.speech(req, res)
      apiError(res, 404, `No route for ${req.method} ${path}`, 'invalid_request_error', 'not_found')
    } catch (err) {
      if (!res.headersSent) apiError(res, 400, (err as Error).message)
      else res.end()
    }
  }

  private async chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsed = await this.body<ChatBody>(req, res)
    if (!parsed) return
    const { body } = parsed
    const target = this.target(body.model, res)
    if (!target) return
    const messages = readMessages(body)
    if (typeof messages === 'string') return apiError(res, 400, messages)
    const tools = readTools(body)
    if (typeof tools === 'string') return apiError(res, 400, tools)
    await this.serve(res, target, messages, tools, chatWriter(res, body.stream === true, body.model as string, !!body.stream_options?.include_usage))
  }

  private async messages(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const parsed = await this.body<Record<string, unknown>>(req, res)
    if (!parsed) return
    const { body, raw } = parsed
    const entry = logged.get(res)
    if (entry && Array.isArray(body.tools)) entry.tools = body.tools.length
    const gatewayKey = req.headersDistinct[NATIVE_GATEWAY_KEY_HEADER]?.[0]
    if (gatewayKey !== undefined) {
      if (typeof body.model !== 'string' || !/^claude-[a-z0-9._-]+$/i.test(body.model)) {
        return apiError(res, 400, 'Native Anthropic requests need a Claude API model ID, e.g. claude-sonnet-4-6')
      }
      const bearer = /^Bearer ([^\s,]+)$/i.exec(req.headers.authorization ?? '')
      const apiKey = req.headersDistinct['x-api-key']
      if (bearer && !sameKey(bearer[1], gatewayKey)) {
        return this.nativeMessages(req, res, path, raw, { authorization: bearer[0] }, body.model)
      }
      if (apiKey?.length === 1 && /^[^\s,]+$/.test(apiKey[0]) && !sameKey(apiKey[0], gatewayKey)) {
        return this.nativeMessages(req, res, path, raw, { 'x-api-key': apiKey[0] }, body.model)
      }
      return apiError(res, 401, 'Native Anthropic requests need a Claude login bearer token or an Anthropic x-api-key', 'authentication_error')
    }
    if (this.deps.anthropicApiKey && typeof body.model === 'string' && /^claude-[a-z0-9._-]+$/i.test(body.model)) {
      return this.nativeMessages(req, res, path, raw, { 'x-api-key': this.deps.anthropicApiKey }, body.model)
    }
    if (path === '/v1/messages/count_tokens') return sendJson(res, 200, { input_tokens: countTokens(body) })
    const target = this.target(body.model, res)
    if (!target) return
    const read = readAnthropic(body)
    if (typeof read === 'string') return apiError(res, 400, read)
    await this.serve(res, target, read.messages, read.tools, anthropicWriter(res, body.stream === true, body.model as string))
  }

  private async nativeMessages(req: IncomingMessage, res: ServerResponse, path: string, body: Buffer, auth: AnthropicAuth, model: string): Promise<void> {
    const entry = path === '/v1/models' ? undefined : logged.get(res)
    if (entry) {
      entry.subscription = 'claude'
      noteRoute(model, 'direct')
    }
    await this.turn()
    this.emit('change')
    try {
      if (res.destroyed) return
      const status = await forwardAnthropic(req, res, path, body, auth, entry)
      if (status < 400) this.served++
      this.lastError = status >= 400 ? `Anthropic API returned HTTP ${status}` : null
    } catch {
      if (!res.destroyed && !res.headersSent) {
        this.lastError = 'Could not reach the Anthropic API'
        anthropicWriter(res, false, model).fail(502, 'server_error', null, this.lastError)
      }
    } finally {
      this.release()
      this.emit('change')
    }
  }

  private async responses(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsed = await this.body<Record<string, unknown>>(req, res)
    if (!parsed) return
    const { body } = parsed
    const target = this.target(body.model, res)
    if (!target) return
    const read = readResponses(body)
    if (typeof read === 'string') return apiError(res, 400, read)
    await this.serve(res, target, read.messages, read.tools, responsesWriter(res, body.stream === true, body.model as string, read.routes))
  }

  /**
   * Sends a speech request on to VoiceStudioRed and its answer back as it comes (audio, text or events). The model
   * is VoiceStudioRed's OpenAI alias for the engine active there: engines are picked in VoiceStudioRed.
   */
  private async voiceStudio(res: ServerResponse, route: { url: string; key: string }, path: string, body: BodyInit, type?: string): Promise<void> {
    noteRoute(`voicestudio ${route.url}`, 'local')
    const stop = new AbortController()
    res.on('close', () => { if (!res.writableFinished) stop.abort() })
    let upstream: Response
    try {
      upstream = await fetch(`${route.url}/v1${path}`, {
        method: 'POST', body, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(VOICESTUDIO_TIMEOUT_MS)]),
        headers: { ...(type ? { 'content-type': type } : {}), ...(route.key ? { authorization: `Bearer ${route.key}` } : {}) }
      })
    } catch (err) {
      if (stop.signal.aborted) return
      this.lastError = `Could not reach VoiceStudioRed at ${route.url}: ${(err as Error).message}`
      return apiError(res, 502, `${this.lastError}. Is it running, with this address set on the API tab?`, 'server_error', 'voicestudio_unreachable')
    }
    if (upstream.status < 400) this.served++
    else this.lastError = `VoiceStudioRed returned HTTP ${upstream.status}`
    // Set apart from writeHead, so the request log can read the type and keep audio out of it.
    res.setHeader('content-type', upstream.headers.get('content-type') ?? 'application/octet-stream')
    res.writeHead(upstream.status)
    try {
      for await (const chunk of upstream.body ?? []) res.write(chunk)
    } catch { /* caller or VoiceStudioRed went away */ }
    res.end()
  }

  /** OpenAI's text-to-speech request: Piper with the voice set on the API tab, or VoiceStudioRed. */
  private async speech(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const route = this.deps.transcription?.() ?? null
    if (!route || (route.engine === 'whisper' && (!route.voice || !this.deps.speak))) {
      return apiError(res, 404, 'Text-to-speech is off: pick a Piper voice, or VoiceStudioRed as the engine, under Audio on the API tab of AI Desktop Proxy', 'invalid_request_error', 'not_found')
    }
    const parsed = await this.body<Record<string, unknown>>(req, res)
    if (!parsed) return
    const { input, response_format: rawFormat, speed: rawSpeed } = parsed.body
    if (typeof input !== 'string' || !input.trim()) return apiError(res, 400, '"input" with the text to speak is required')
    if (route.engine === 'voicestudio') {
      return this.voiceStudio(res, route, '/audio/speech', JSON.stringify({ ...parsed.body, model: 'tts-1' }), 'application/json')
    }
    if (input.length > 4096) return apiError(res, 400, '"input" may be at most 4096 characters')
    const format = (rawFormat ?? 'mp3') as SpeechFormat
    if (!SPEECH_FORMATS.includes(format)) return apiError(res, 400, `response_format must be one of ${SPEECH_FORMATS.join(', ')}`)
    const speed = rawSpeed === undefined ? 1 : Number(rawSpeed)
    if (!(speed >= 0.25 && speed <= 4)) return apiError(res, 400, 'speed must be from 0.25 to 4')
    if (parsed.body.stream_format === 'sse') return apiError(res, 400, 'Piper answers whole audio files: leave out stream_format "sse"')
    const stop = new AbortController()
    res.on('close', () => { if (!res.writableFinished) stop.abort() })
    let audio: Buffer
    try {
      audio = await this.deps.speak!(route.voice, input, { speed, format, signal: stop.signal })
    } catch (err) {
      if (stop.signal.aborted) return
      this.lastError = (err as Error).message
      return apiError(res, 500, (err as Error).message, 'server_error')
    }
    this.served++
    res.setHeader('content-type', SPEECH_TYPES[format])
    res.writeHead(200, { 'content-length': audio.length })
    res.end(audio)
  }

  /** OpenAI's transcription request (multipart/form-data), answered by the local Whisper (whisper.ts) or VoiceStudioRed. */
  private async transcription(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const config = this.deps.transcription?.() ?? null
    if (!config || (config.engine === 'whisper' && !this.deps.transcribe)) {
      return apiError(res, 404, 'Audio transcription is off: turn it on on the API tab of AI Desktop Proxy', 'invalid_request_error', 'not_found')
    }
    const type = req.headers['content-type'] ?? ''
    if (!type.startsWith('multipart/form-data')) return apiError(res, 400, 'send the audio as multipart/form-data with a "file" field')
    const raw = await readBody(req)
    const form = await new Request('http://127.0.0.1/', { method: 'POST', headers: { 'content-type': type }, body: new Uint8Array(raw) }).formData()
      .catch(() => { throw new Error('body is not valid multipart/form-data') })
    const field = (name: string): string => { const v = form.get(name); return typeof v === 'string' ? v.trim() : '' }
    const entry = logged.get(res)
    if (entry) {
      // The audio itself is not text: the log shows the fields and the file's name and size.
      const fields = [...form.entries()].map(([k, v]) => `${k}: ${typeof v === 'string' ? v : `${v.name} (${v.size} bytes, ${v.type || 'no type'})`}`).join('\n')
      Object.assign(entry, { request: clip('', fields), requestChars: raw.length, model: field('model') || null })
    }
    const file = form.get('file')
    if (!(file instanceof Blob) || !file.size) return apiError(res, 400, 'the "file" field with the audio is missing or empty')
    const format = (field('response_format') || 'json') as ResponseFormat
    if (!RESPONSE_FORMATS.includes(format)) return apiError(res, 400, `response_format must be one of ${RESPONSE_FORMATS.join(', ')}`)
    const language = field('language').toLowerCase()
    if (language && !/^[a-z]{2,3}$/.test(language)) return apiError(res, 400, 'language must be an ISO-639-1 code such as "en" or "uk"')
    const temperature = field('temperature') === '' ? null : Number(field('temperature'))
    if (temperature !== null && !(temperature >= 0 && temperature <= 1)) return apiError(res, 400, 'temperature must be from 0 to 1')
    const granularities = [...form.getAll('timestamp_granularities[]'), ...form.getAll('timestamp_granularities')].map(String)
    const words = format === 'verbose_json' && granularities.includes('word')
    if (config.engine === 'voicestudio') {
      // The request as it came, with VoiceStudioRed's alias for its active speech-to-text engine and the app's language.
      const out = new FormData()
      for (const [k, v] of form.entries()) if (k !== 'model' && k !== 'language') out.append(k, v)
      out.set('model', 'whisper-1')
      if (config.language || language) out.set('language', config.language || language)
      return this.voiceStudio(res, config, '/audio/transcriptions', out)
    }
    if (!this.deps.transcribe) return
    const stop = new AbortController()
    res.on('close', () => { if (!res.writableFinished) stop.abort() })
    let transcript: Transcript
    try {
      transcript = await this.deps.transcribe(config, Buffer.from(await file.arrayBuffer()), file instanceof File ? file.name : '', {
        language: config.language || language, prompt: field('prompt'), temperature, words, signal: stop.signal
      })
    } catch (err) {
      if (stop.signal.aborted) return
      this.lastError = (err as Error).message
      return apiError(res, 500, (err as Error).message, 'server_error')
    }
    this.served++
    const body = formatTranscript(transcript, format, words, !granularities.length || granularities.includes('segment'))
    if (typeof body !== 'string') return sendJson(res, 200, body)
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(body) })
    res.end(body)
  }

  private async body<T>(req: IncomingMessage, res: ServerResponse): Promise<{ body: T; raw: Buffer } | null> {
    try {
      const raw = await readBody(req)
      const text = raw.toString('utf8')
      const entry = logged.get(res)
      if (entry) Object.assign(entry, { request: clip('', text), requestChars: text.length })
      const body = JSON.parse(text) as unknown
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        const { model, stream } = body as { model?: unknown; stream?: unknown }
        if (entry) Object.assign(entry, { model: typeof model === 'string' ? model : null, stream: stream === true })
        return { body: body as T, raw }
      }
      apiError(res, 400, 'body must be a JSON object')
    } catch (err) {
      apiError(res, 400, err instanceof SyntaxError ? 'body is not valid JSON' : (err as Error).message)
    }
    return null
  }

  private target(model: unknown, res: ServerResponse): { id: SubscriptionId; model: string } | null {
    const target = typeof model === 'string' ? parseModel(model) : null
    const entry = logged.get(res)
    if (entry && target) entry.subscription = target.id
    if (!target) apiError(res, 404, `Unknown model ${String(model)}: use one from GET /v1/models, e.g. claude/sonnet`, 'invalid_request_error', 'model_not_found')
    return target
  }

  /** Runs the tool for one request of any format and hands what it says to the format's writer. */
  private async serve(res: ServerResponse, target: { id: SubscriptionId; model: string }, messages: ChatTurn[], tools: ClientTool[], writer: Writer): Promise<void> {
    if (messages.some((m) => m.images) && !IMAGE_INPUT.includes(target.id)) {
      return writer.fail(400, 'invalid_request_error', 'images_not_supported', `images are not supported with ${target.id}: use claude or codex`)
    }
    if (tools.length && !FUNCTION_CALLING.includes(target.id)) {
      return writer.fail(400, 'invalid_request_error', 'tools_not_supported', `tools (function calling) are not supported with ${target.id}: use claude or codex`)
    }
    const entry = logged.get(res)
    if (entry) entry.tools = tools.length
    const controller = new AbortController()
    // The caller went away: stop the tool instead of letting it answer nobody.
    res.on('close', () => { if (!res.writableFinished) controller.abort() })
    await this.turn()
    this.emit('change')
    try {
      const onDelta = (text: string): void => writer.delta(text)
      // With functions: carry on the session waiting for these results, or start one for this conversation.
      const resumed = tools.length ? await this.bridge.resume(trailingResults(messages), onDelta, controller.signal) : null
      if (entry && resumed) entry.resumed = true
      const answer = !tools.length
        ? await this.deps.answer(target.id, target.model, messages, onDelta, controller.signal)
        : resumed
          ?? await this.bridge.start(tools, (mcpUrl, delta, signal) => this.deps.answer(target.id, target.model, messages, delta, signal, mcpUrl),
            onDelta, controller.signal, callerFolder(messages))
      this.served++
      this.lastError = null
      if (entry) {
        Object.assign(entry, { finish: answer.finish, inputTokens: answer.usage.inputTokens, outputTokens: answer.usage.outputTokens,
          toolCalls: (answer.toolCalls ?? []).map((c) => c.name) })
      }
      writer.done(answer)
    } catch (err) {
      if (controller.signal.aborted) return
      const message = (err as Error).message
      this.lastError = message
      const { status, type, code } = statusOf(err)
      writer.fail(status, type, code, message)
    } finally {
      this.release()
      this.emit('change')
    }
  }
}

/** The chat completions format: one JSON answer, or chunks ending with [DONE]. */
function chatWriter(res: ServerResponse, stream: boolean, model: string, includeUsage: boolean): Writer {
  const id = `chatcmpl-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const chunk = (delta: object, finish: string | null): string =>
    `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  let started = false
  const start = (): void => {
    if (started) return
    started = true
    startStream(res)
    res.write(chunk({ role: 'assistant', content: '' }, null))
  }
  return {
    delta(text) {
      if (!stream) return
      start()
      res.write(chunk({ content: text }, null))
    },
    done(answer) {
      const toolCalls = answer.toolCalls?.map((c, index) => ({ index, id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } }))
      const usage = { prompt_tokens: answer.usage.inputTokens, completion_tokens: answer.usage.outputTokens,
        total_tokens: answer.usage.inputTokens + answer.usage.outputTokens }
      if (stream) {
        start()
        if (toolCalls) res.write(chunk({ tool_calls: toolCalls }, null))
        res.write(chunk({}, answer.finish))
        if (includeUsage) res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage })}\n\n`)
        res.end('data: [DONE]\n\n')
      } else {
        sendJson(res, 200, {
          id, object: 'chat.completion', created, model,
          choices: [{
            index: 0,
            message: toolCalls
              ? { role: 'assistant', content: answer.text || null, tool_calls: toolCalls.map(({ index: _, ...c }) => c) }
              : { role: 'assistant', content: answer.text },
            finish_reason: answer.finish
          }],
          usage
        })
      }
    },
    fail(status, type, code, message) {
      if (!started) apiError(res, status, message, type, code)
      else res.end(`data: ${JSON.stringify({ error: { message, type, code } })}\n\n`)
    }
  }
}
