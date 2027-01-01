import type { IncomingMessage } from 'node:http'
import type { Transform } from 'node:stream'
import * as zlib from 'node:zlib'
import type { ApiRequestEntry } from '@shared/ipc'
import { logObserver, recordAnthropic } from '../subscriptions/anthropic-log'
import { clip, label, noteCall, RequestLog } from '../subscriptions/requestlog'
import type { Listener } from './route'

/**
 * The log of the agents' own requests, read from copies of what the built-in proxy passes on. Nothing here may fail
 * or hold up a request: every entry point swallows its errors, and what is too large to read is skipped. Only model
 * requests are logged, and of their headers only the User-Agent, so never a login.
 */

const MODEL_PATHS: Record<Listener, RegExp> = { claude: /^\/v1\/messages$/, codex: /^\/v1\/responses(\/compact)?$/ }
/** The largest request body, event or WebSocket message that is read for its details. */
const MAX_PARSED = 16 * 1024 * 1024
/** A compressed body is unpacked up to here: a small one can hold gigabytes. */
const MAX_UNPACKED = 64 * 1024 * 1024

/** What a request asks for. Agents send only what is new, naming the answer they go on from. */
function readRequest(entry: ApiRequestEntry, body: any): void {
  if (!body || typeof body !== 'object') return
  entry.model = label(body.model)
  entry.stream = body.stream === true || entry.method === 'WS'
  entry.tools = Array.isArray(body.tools) ? body.tools.length : 0
  entry.continues = label(body.thread?.previous_message_id) ?? label(body.previous_response_id)
}

/** One event (or a whole JSON answer) of the Responses API. */
export function recordResponses(entry: ApiRequestEntry, json: string): void {
  let event: any
  try { event = JSON.parse(json) } catch { return }
  if (!event || typeof event !== 'object') return
  const item = event.type === 'response.output_item.done' ? event.item : null
  if (typeof item?.type === 'string' && item.type.endsWith('_call')) noteCall(entry, label(item.name) ?? item.type.slice(0, -5))
  if (event.type === 'error') {
    entry.finish = 'failed'
    const status = event.status ?? event.status_code
    if (typeof status === 'number') entry.status = status
  }
  const response = event.response ?? (event.object?.startsWith?.('response') ? event : null)
  if (!response) return
  entry.answerId = label(response.id) ?? entry.answerId
  entry.ranModel = label(response.model) ?? entry.ranModel
  if (typeof response.usage?.input_tokens === 'number') entry.inputTokens = response.usage.input_tokens
  if (typeof response.usage?.output_tokens === 'number') entry.outputTokens = response.usage.output_tokens
  const end = /^response\.(completed|incomplete|failed)$/.exec(event.type ?? '')
  if (end) entry.finish = end[1]
}

/** A Map, as the name comes from a header and must not find `constructor` and the like. */
const DECODERS = new Map<string, (() => Transform) | undefined>([
  ['gzip', zlib.createGunzip], ['x-gzip', zlib.createGunzip], ['deflate', zlib.createInflate], ['br', zlib.createBrotliDecompress],
  // Node 22.15 and later
  ['zstd', (zlib as { createZstdDecompress?: () => Transform }).createZstdDecompress]
])

interface Sink { write(chunk: Buffer): void; end(): void }

/** Undoes a body's Content-Encoding on our copy of it. */
function decoded(encoding: string | undefined, sink: Sink, unreadable: (encoding: string) => void): Sink {
  const name = (encoding ?? 'identity').trim().toLowerCase()
  if (name === 'identity' || !name) return sink
  const make = DECODERS.get(name)
  if (!make) {
    unreadable(name.slice(0, 40))
    return { write: () => {}, end: () => {} }
  }
  const stream = make()
  let unpacked = 0
  stream.on('data', (d: Buffer) => {
    unpacked += d.length
    if (unpacked > MAX_UNPACKED) stream.destroy()
    else guard(() => sink.write(d))
  })
  stream.on('end', () => guard(() => sink.end()))
  stream.on('error', () => {}) // cut off or not what it said: what was read so far stays
  return { write: (d) => { if (!stream.destroyed) stream.write(d) }, end: () => { if (!stream.destroyed) stream.end() } }
}

/** The log must never fail a request. */
function guard<T>(run: () => T): T | null {
  try { return run() } catch { return null }
}

const finished = (entry: ApiRequestEntry): void => void (entry.ms ??= Date.now() - Date.parse(entry.at))

/** One HTTP request and its answer. */
export class HttpTap {
  private readonly body: Sink
  private answerBody: Sink | null = null

  constructor(private readonly entry: ApiRequestEntry, private readonly listener: Listener, req: IncomingMessage) {
    let parts: Buffer[] = []
    let size = 0
    const text = new TextDecoder()
    this.body = decoded(req.headers['content-encoding'], {
      write: (d) => {
        size += d.length
        if (size <= MAX_PARSED) parts.push(d)
        else parts = []
        const t = text.decode(d, { stream: true })
        entry.requestChars += t.length
        entry.request = clip(entry.request, t)
      },
      end: () => {
        if (size <= MAX_PARSED) readRequest(entry, JSON.parse(Buffer.concat(parts).toString()))
        parts = []
      }
    }, (encoding) => { entry.request = `(${encoding} body, not readable here)` })
  }

  route(via: 'headroom' | 'direct'): void { this.entry.via = via }
  request = (chunk: Buffer): void => { guard(() => this.body.write(chunk)) }
  requestEnd = (): void => { guard(() => this.body.end()) }

  answer(status: number, headers: IncomingMessage['headers']): void {
    guard(() => {
      const { entry } = this
      entry.status = status
      const mime = headers['content-type']?.split(';')[0].trim().toLowerCase() || (entry.stream ? 'text/event-stream' : 'application/json')
      const observer = logObserver(entry, mime, this.listener === 'claude' ? recordAnthropic : recordResponses, MAX_PARSED)
      const text = new TextDecoder()
      this.answerBody = decoded(headers['content-encoding'], {
        write: (d) => {
          const t = text.decode(d, { stream: true })
          entry.responseChars += t.length
          entry.response = clip(entry.response, t)
          observer?.write(d)
        },
        end: () => observer?.end()
      }, (encoding) => { entry.response = `(${encoding} body, not readable here)` })
    })
  }
  response = (chunk: Buffer): void => { guard(() => this.answerBody?.write(chunk)) }

  /** An answer of the proxy's own. */
  failed(status: number, text: string): void {
    Object.assign(this.entry, { status, response: text, responseChars: text.length })
  }

  close(whole: boolean): void {
    guard(() => {
      finished(this.entry)
      if (whole) this.answerBody?.end()
      else this.entry.finish = 'cut off'
    })
  }
}

/** Reads text messages out of WebSocket bytes, split anywhere. Follows the frames even while nobody wants the text. */
export class FrameReader {
  private head: number[] = []
  /** Payload bytes still to come; null while reading a header. */
  private left: number | null = null
  private mask: number[] | null = null
  private at = 0
  private control = false
  private last = false
  /** The message being put together; null when it is not wanted. */
  private parts: Buffer[] | null = null
  private size = 0

  constructor(private readonly wanted: () => boolean, private readonly message: (text: string) => void) {}

  write(chunk: Buffer): void {
    let i = 0
    while (i < chunk.length) {
      if (this.left === null) {
        this.head.push(chunk[i++])
        this.header()
      } else {
        const take = Math.min(this.left, chunk.length - i)
        if (this.parts && !this.control) this.collect(chunk.subarray(i, i + take))
        this.at += take
        this.left -= take
        i += take
      }
      if (this.left === 0) this.frameEnd()
    }
  }

  private header(): void {
    const h = this.head
    if (h.length < 2) return
    const short = h[1] & 0x7f
    const extra = short === 126 ? 2 : short === 127 ? 8 : 0
    const masked = (h[1] & 0x80) !== 0
    if (h.length < 2 + extra + (masked ? 4 : 0)) return
    this.left = extra ? h.slice(2, 2 + extra).reduce((n, b) => n * 256 + b, 0) : short
    this.mask = masked ? h.slice(2 + extra) : null
    this.at = 0
    const opcode = h[0] & 0x0f
    this.control = opcode >= 8
    this.last = (h[0] & 0x80) !== 0
    if (!this.control && opcode !== 0) {
      // A new message. Only plain text is read: 0x70 are the bits of extensions such as compression.
      this.parts = opcode === 1 && (h[0] & 0x70) === 0 && this.wanted() ? [] : null
      this.size = 0
    }
    this.head = []
  }

  private collect(bytes: Buffer): void {
    this.size += bytes.length
    if (this.size > MAX_PARSED) {
      this.parts = null
      return
    }
    const copy = Buffer.from(bytes)
    if (this.mask) for (let i = 0; i < copy.length; i++) copy[i] ^= this.mask[(this.at + i) & 3]
    this.parts!.push(copy)
  }

  private frameEnd(): void {
    this.left = null
    if (this.control || !this.last || !this.parts) return
    const text = Buffer.concat(this.parts).toString()
    this.parts = null
    this.message(text)
  }
}

/** One Codex WebSocket: each `response.create` on it is an entry, and what comes back belongs to the latest. */
export class SocketTap {
  private entry: ApiRequestEntry | null = null
  private via: 'headroom' | 'direct' = 'direct'
  private readonly fromClient: FrameReader
  private readonly fromProvider: FrameReader

  constructor(private readonly log: RequestLog, private readonly path: string, private readonly agent: string | null) {
    this.fromClient = new FrameReader(() => log.enabled, (text) => this.asked(text))
    this.fromProvider = new FrameReader(() => log.enabled && !!this.entry, (text) => this.answered(text))
  }

  route(via: 'headroom' | 'direct'): void { this.via = via }
  client = (chunk: Buffer): void => { guard(() => this.fromClient.write(chunk)) }
  provider = (chunk: Buffer): void => { guard(() => this.fromProvider.write(chunk)) }

  /** The provider did not accept the WebSocket, e.g. for an expired login or a limit. */
  refused(status: number): void {
    const entry = this.begin()
    if (entry) Object.assign(entry, { status, ms: 0, finish: 'WebSocket refused' })
  }

  close(): void {
    if (this.entry) this.end('cut off')
  }

  private begin(): ApiRequestEntry | null {
    const entry = this.log.begin('WS', this.path, this.agent, 'codex')
    if (entry) entry.via = this.via
    return entry
  }

  private end(finish: string): void {
    const { entry } = this
    this.entry = null
    if (!entry) return
    entry.finish ??= finish
    finished(entry)
  }

  private asked(text: string): void {
    const body = JSON.parse(text)
    if (body?.type !== 'response.create') return
    this.close()
    const entry = (this.entry = this.begin())
    if (!entry) return
    entry.request = clip('', text)
    entry.requestChars = text.length
    readRequest(entry, body)
  }

  private answered(text: string): void {
    const { entry } = this
    if (!entry) return
    const event = `data: ${text}\n\n`
    entry.responseChars += event.length
    entry.response = clip(entry.response, event)
    recordResponses(entry, text)
    if (!entry.finish) return
    if (entry.finish !== 'failed') entry.status = 200
    this.end(entry.finish)
  }
}

export class AgentLog {
  readonly log = new RequestLog()

  http(listener: Listener, req: IncomingMessage): HttpTap | null {
    return guard(() => {
      const path = (req.url ?? '').split('?')[0]
      if (req.method !== 'POST' || !MODEL_PATHS[listener].test(path)) return null
      const entry = this.log.begin('POST', path, req.headers['user-agent'] ?? null, listener)
      return entry && new HttpTap(entry, listener, req)
    })
  }

  /** Follows every Codex socket, as the log may be turned on while it is open. */
  socket(listener: Listener, req: IncomingMessage): SocketTap | null {
    return guard(() => {
      const path = (req.url ?? '').split('?')[0]
      return listener === 'codex' && MODEL_PATHS.codex.test(path) ? new SocketTap(this.log, path, req.headers['user-agent'] ?? null) : null
    })
  }
}
