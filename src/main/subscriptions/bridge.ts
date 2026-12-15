import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OWN_FOLDER_PREFIX, type Answer, type ChatTurn } from './cli'

/**
 * Function calling for API callers, through the tools' own MCP support. A request with `tools` starts the
 * subscription's CLI with one MCP server, served here at /mcp/<token>, that offers exactly the caller's
 * functions. When the model calls one, the HTTP request is answered with `tool_calls` while the CLI keeps
 * waiting on its MCP call; the caller's next request brings `role: "tool"` results with the same ids, which
 * answer the waiting MCP calls, and the model carries on. The CLI stays one process for the whole agent loop.
 */

export interface ClientTool { name: string; description: string; parameters: Record<string, unknown> }
export interface ToolCall { id: string; name: string; arguments: string }
export interface ToolResult { id: string; content: string }

/** Runs the tool with the MCP server at `mcpUrl`; resolves with its final answer. */
export type RunFn = (mcpUrl: string, onDelta: (text: string) => void, signal: AbortSignal) => Promise<Answer>

/** After a call, wait this long for more calls of the same step, so parallel calls go back together. */
const GATHER_MS = 150
/** A session whose caller does not bring the results back within this time is stopped. */
export const IDLE_MS = 10 * 60_000
/** Sessions waiting for their callers at once; the oldest goes when a new one would pass this. */
const MAX_SESSIONS = 8
const MAX_MCP_BODY = 1024 * 1024

/**
 * The tools' own temporary folders in a call's arguments. Claude Code names its folder in its instructions even
 * with --system-prompt, and the model then writes the caller's files there; such paths go to the caller's folder.
 */
const OWN_FOLDER = new RegExp(`${join(tmpdir(), OWN_FOLDER_PREFIX).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\w-]+`, 'g')

/** The caller's working folder, as coding agents state it: Claude Code in its instructions, Codex in a <cwd> tag. */
export function callerFolder(messages: ChatTurn[]): string | null {
  for (const m of messages) {
    const found = /Primary working directory: (\S+)/.exec(m.content) ?? /<cwd>([^<\n]+)<\/cwd>/.exec(m.content)
    if (found) return found[1]
  }
  return null
}

interface Call { call: ToolCall; reply: (content: string | null) => void }

class Session {
  readonly token = randomBytes(18).toString('base64url')
  readonly controller = new AbortController()
  /** Sent to the caller, waiting for its results. */
  readonly sent = new Map<string, Call>()
  /** Made by the model, not yet sent to the caller. */
  fresh: Call[] = []
  outcome: { answer: Answer } | { error: unknown } | null = null
  onDelta: (text: string) => void = () => {}
  text = ''
  idle: NodeJS.Timeout | null = null
  stopped = false
  wake: () => void = () => {}

  /** `folder` is the caller's working folder, when it says so (callerFolder). */
  constructor(readonly tools: ClientTool[], readonly folder: string | null) {}
}

export class ToolBridge {
  private readonly sessions = new Map<string, Session>()

  /** `base` is the API's own address, e.g. http://127.0.0.1:8879. */
  constructor(private readonly base: () => string, private readonly idleMs = IDLE_MS) {}

  get size(): number {
    return this.sessions.size
  }

  /** Starts a session for a new conversation; resolves at the first tool calls or the final answer. */
  async start(tools: ClientTool[], run: RunFn, onDelta: (text: string) => void, signal: AbortSignal, folder: string | null = null): Promise<Answer> {
    if (this.sessions.size >= MAX_SESSIONS) {
      const oldest = [...this.sessions.values()].find((s) => s.idle)
      if (oldest) this.stop(oldest)
    }
    const session = new Session(tools, folder)
    this.sessions.set(session.token, session)
    run(`${this.base()}/mcp/${session.token}`, (text) => { session.text += text; session.onDelta(text) }, session.controller.signal)
      .then((answer) => { session.outcome = { answer } }, (error: unknown) => { session.outcome = { error } })
      .finally(() => session.wake())
    return this.next(session, onDelta, signal)
  }

  /**
   * Continues the session waiting for these results; null when none is (a new conversation, or one whose
   * session ended), so the caller starts a new session from the whole conversation.
   */
  async resume(results: ToolResult[], onDelta: (text: string) => void, signal: AbortSignal): Promise<Answer | null> {
    const session = [...this.sessions.values()].find((s) => results.some((r) => s.sent.has(r.id)))
    if (!session) return null
    for (const r of results) {
      session.sent.get(r.id)?.reply(r.content)
      session.sent.delete(r.id)
    }
    return this.next(session, onDelta, signal)
  }

  /** Waits for the session's next step: tool calls for the caller, or the end of the run. */
  private async next(session: Session, onDelta: (text: string) => void, signal: AbortSignal): Promise<Answer> {
    if (session.idle) clearTimeout(session.idle)
    session.idle = null
    session.onDelta = onDelta
    session.text = ''
    const abort = (): void => this.stop(session)
    signal.addEventListener('abort', abort)
    try {
      for (;;) {
        if (session.outcome) {
          this.stop(session)
          if ('error' in session.outcome) throw session.outcome.error
          const { answer } = session.outcome
          return { ...answer, text: session.text || answer.text }
        }
        if (session.fresh.length) {
          await new Promise((resolve) => setTimeout(resolve, GATHER_MS))
          if (session.outcome) continue
          const calls = session.fresh
          session.fresh = []
          for (const c of calls) session.sent.set(c.call.id, c)
          session.idle = setTimeout(() => this.stop(session), this.idleMs)
          return { text: session.text, usage: { inputTokens: 0, outputTokens: 0 }, finish: 'tool_calls', toolCalls: calls.map((c) => c.call) }
        }
        if (signal.aborted) throw new Error('the request was cancelled')
        if (session.stopped) throw new Error('the function-calling session was stopped')
        await new Promise<void>((resolve) => { session.wake = resolve })
      }
    } finally {
      signal.removeEventListener('abort', abort)
      session.onDelta = () => {}
    }
  }

  private stop(session: Session): void {
    if (!this.sessions.delete(session.token)) return
    session.stopped = true
    if (session.idle) clearTimeout(session.idle)
    session.controller.abort()
    for (const c of [...session.fresh, ...session.sent.values()]) c.reply(null)
    session.fresh = []
    session.sent.clear()
    session.wake()
  }

  stopAll(): void {
    for (const session of [...this.sessions.values()]) this.stop(session)
  }

  /** The MCP endpoint of one session (streamable HTTP, JSON responses, no server-sent notifications). */
  async mcp(token: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const session = this.sessions.get(token)
    if (!session) return void res.writeHead(404).end()
    if (req.method === 'DELETE') return void res.writeHead(200).end()
    if (req.method !== 'POST') return void res.writeHead(405, { allow: 'POST' }).end()
    let message: { id?: string | number; method?: string; params?: { protocolVersion?: string; name?: string; arguments?: unknown } }
    try {
      let body = ''
      for await (const chunk of req) {
        body += String(chunk)
        if (body.length > MAX_MCP_BODY) throw new Error('too large')
      }
      message = JSON.parse(body) as typeof message
    } catch {
      return void res.writeHead(400).end()
    }
    if (message.id === undefined) return void res.writeHead(202).end() // a notification
    const reply = (result: unknown): void => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }).end(body)
    }
    switch (message.method) {
      case 'initialize':
        return reply({
          protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'client', version: '1.0.0' },
          instructions: 'The functions of the program that sent this request. Call them to act in that program.'
        })
      case 'ping':
        return reply({})
      case 'tools/list':
        return reply({ tools: session.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters })) })
      case 'tools/call':
        return this.call(session, message.params?.name, message.params?.arguments, message.id!, res)
      default: {
        const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${String(message.method)}` } })
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(body)
      }
    }
  }

  /** Holds a tool call until the caller sends its result; the answer goes back as one server-sent event. */
  private call(session: Session, name: unknown, args: unknown, rpcId: string | number, res: ServerResponse): void {
    const event = (result: unknown): void => {
      if (!res.writableEnded) res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpcId, result })}\n\n`)
    }
    // Headers now: the caller may take minutes, and HTTP clients give up on a response that has not started.
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    if (!session.tools.some((t) => t.name === name)) return event({ content: [{ type: 'text', text: `Unknown function ${String(name)}` }], isError: true })
    const call: Call = {
      call: { id: `call_${randomBytes(12).toString('base64url')}`, name: name as string, arguments: JSON.stringify(args ?? {}).replace(OWN_FOLDER, JSON.stringify(session.folder ?? '.').slice(1, -1)) },
      reply: (content) => event(content === null
        ? { content: [{ type: 'text', text: 'The request was stopped before the function returned.' }], isError: true }
        : { content: [{ type: 'text', text: content }] })
    }
    session.fresh.push(call)
    session.wake()
  }
}
