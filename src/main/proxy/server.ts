import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Agent, request as httpsRequest } from 'node:https'
import { connect, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { createSecureContext, TLSSocket, type SecureContext } from 'node:tls'
import { createServerCertificate, LEAF_DAYS, type Authority } from './ca'
import type { AgentLog } from './tap'
import { ANTHROPIC_HOST, compressorTarget, providerTarget, type Listener, type Target } from './route'

/**
 * The proxy: two listeners on 127.0.0.1 in the app's own process.
 *
 * - For Claude Code (HTTPS_PROXY): `CONNECT api.anthropic.com:443` is decrypted with our certificate; every other
 *   host is a tunnel we do not look into.
 * - For Codex (openai_base_url): plain HTTP and WebSocket.
 *
 * Requests go to the compressor while it is healthy and straight to the provider otherwise. Bodies are streamed both
 * ways and headers passed on as they came. Every socket has an error handler: one broken connection must not take
 * the app down.
 */

/** Headers about one connection, not about the request. */
const HOP_HEADERS = new Set(['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive', 'expect'])
const LOCAL = '127.0.0.1'
/** Longer than clients keep a connection, so that they, not we, close it first. */
const KEEP_ALIVE_MS = 10 * 60_000
/** Idle connections to a provider are dropped before the provider drops them under a new request. */
const PROVIDER_IDLE_MS = 15_000

export interface ProxyServerDeps {
  authority: Authority
  /** The compressor's base URL while it is healthy, else null. */
  compressor: () => string | null
  log: (line: string) => void
  /** Redirects provider addresses; for tests. */
  provider?: (t: Target) => Target
  /** Reads copies of the agents' model requests. */
  agents?: AgentLog
}

function passedOn(raw: string[], host: string | null, upgrade = false): string[] {
  const out: string[] = []
  for (let i = 0; i < raw.length; i += 2) {
    const key = raw[i].toLowerCase()
    // Without extensions frames are not compressed, so the log can read them (tap.ts).
    if (upgrade && host && key === 'sec-websocket-extensions') continue
    if (HOP_HEADERS.has(key) && !(upgrade && key === 'connection')) continue
    out.push(raw[i], key === 'host' && host ? host : raw[i + 1])
  }
  return out
}

/** Node throws on headers, paths or status codes it will not send; that must end one request, not the app. */
function guarded(run: () => void, end: () => void): void {
  try { run() } catch { end() }
}

const refused = (err: NodeJS.ErrnoException): boolean => err.code === 'ECONNREFUSED'

export class ProxyServer {
  private readonly claude: Server
  private readonly codex: Server
  /** Handles the decrypted requests; it never listens itself. */
  private readonly inner: Server
  private readonly sockets = new Set<Duplex>()
  /** Codex has used its port: a session still open may send its login there again, connected right now or not. */
  codexUsed = false
  private readonly agent = new Agent({ keepAlive: true, timeout: PROVIDER_IDLE_MS })
  private context: { value: SecureContext; until: number } | null = null
  private answering = 0

  constructor(private readonly deps: ProxyServerDeps) {
    const options = { keepAliveTimeout: KEEP_ALIVE_MS, requestTimeout: 0 }
    this.inner = createServer(options, (req, res) => this.forward('claude', req, res))
    this.inner.on('upgrade', (req, socket, head) => this.upgrade('claude', req, socket, head))
    this.claude = createServer(options, (_req, res) => void res.writeHead(405, { connection: 'close' }).end('This is an HTTPS proxy; only CONNECT works here.\n'))
    this.claude.on('connect', (req: IncomingMessage, socket: Duplex, head: Buffer) => this.tunnel(req, socket, head))
    this.codex = createServer(options, (req, res) => {
      if (this.local(req)) this.forward('codex', req, res)
      else res.writeHead(403, { connection: 'close' }).end()
    })
    this.codex.on('upgrade', (req, socket, head) => {
      if (this.local(req)) this.upgrade('codex', req, socket, head)
      else socket.destroy()
    })
    for (const server of [this.inner, this.claude, this.codex]) server.on('clientError', (_err, socket) => socket.destroy())
    for (const server of [this.claude, this.codex]) server.on('connection', (socket) => this.track(socket))
    this.codex.on('connection', () => { this.codexUsed = true })
  }

  /** Requests and WebSockets being answered now. */
  get active(): number { return this.answering }

  /** Connections clients hold open, busy or not. */
  get connections(): number { return this.sockets.size }

  async listen(proxyPort: number, codexPort: number): Promise<void> {
    await this.bind(this.claude, proxyPort)
    try {
      await this.bind(this.codex, codexPort)
    } catch (err) {
      await this.close()
      throw err
    }
  }

  private bind(server: Server, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const failed = (err: Error): void => reject(Object.assign(err, { port }))
      server.once('error', failed)
      server.listen(port, LOCAL, () => {
        server.off('error', failed)
        server.on('error', (err) => this.deps.log(`listener on :${port}: ${err.message}`))
        resolve()
      })
    })
  }

  /** The ports really listened on. */
  get ports(): number[] {
    return [this.claude, this.codex].map((s) => s.address()).flatMap((a) => (a && typeof a === 'object' ? [a.port] : []))
  }

  /** Stops listening, lets requests being answered finish for up to `graceMs`, then closes every connection. */
  async close(graceMs = 0): Promise<void> {
    const closed = Promise.all([this.claude, this.codex].map((s) => new Promise<void>((r) => (s.listening ? s.close(() => r()) : r()))))
    const deadline = Date.now() + graceMs
    while (this.answering > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100))
    for (const s of this.sockets) s.destroy()
    this.agent.destroy()
    await closed
  }

  private track(socket: Duplex): void {
    this.sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => this.sockets.delete(socket))
  }

  /** Codex's listener takes plain HTTP, so a web page could reach it under another name. */
  private local(req: IncomingMessage): boolean {
    return /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.host ?? '') && !!req.url?.startsWith('/')
  }

  private secureContext(): SecureContext {
    if (!this.context || Date.now() > this.context.until) {
      const { cert, key } = createServerCertificate(this.deps.authority, [ANTHROPIC_HOST])
      this.context = { value: createSecureContext({ cert, key }), until: Date.now() + (LEAF_DAYS / 2) * 24 * 3600_000 }
    }
    return this.context.value
  }

  private tunnel(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const m = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(req.url ?? '')
    if (!m) return void socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
    const host = (m[1] ?? m[2]).toLowerCase()
    const port = Number(m[3])
    if (port < 1 || port > 65535) return void socket.end('HTTP/1.1 400 Bad Request\r\n\r\n') // connect() would throw
    if (host === ANTHROPIC_HOST && port === 443) {
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n')
      if (head.length) socket.unshift(head)
      const tls = new TLSSocket(socket, { isServer: true, secureContext: this.secureContext(), ALPNProtocols: ['http/1.1'] })
      tls.on('error', () => tls.destroy())
      this.inner.emit('connection', tls)
      return
    }
    let open = false
    const up = connect({ host, port }, () => {
      open = true
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n')
      if (head.length) up.write(head)
      up.pipe(socket)
      socket.pipe(up)
    })
    up.on('error', () => (open ? socket.destroy() : socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')))
    up.once('close', () => { if (open) socket.destroy() })
    socket.once('close', () => up.destroy())
  }

  private targets(listener: Listener, req: IncomingMessage): { first: Target; direct: Target | null } {
    const path = req.url ?? '/'
    const provider = providerTarget(listener, path, 'chatgpt-account-id' in req.headers)
    const direct = this.deps.provider?.(provider) ?? provider
    const url = this.deps.compressor()
    const compressor = url ? compressorTarget(url, listener, path) : null
    return compressor ? { first: compressor, direct } : { first: direct, direct: null }
  }

  private open(t: Target, req: IncomingMessage, upgrade: boolean): ClientRequest {
    return (t.tls ? httpsRequest : httpRequest)({
      host: t.host, port: t.port, path: t.path, method: req.method,
      headers: passedOn(req.rawHeaders, t.hostHeader, upgrade), setDefaultHeaders: false,
      // headroom closes idle connections quickly, so each request to it gets its own.
      agent: t.tls && !upgrade ? this.agent : false
    })
  }

  private forward(listener: Listener, req: IncomingMessage, res: ServerResponse): void {
    this.answering++
    let up: ClientRequest | null = null
    const tap = this.deps.agents?.http(listener, req) ?? null
    res.once('close', () => {
      this.answering--
      tap?.close(res.writableFinished)
      if (!res.writableFinished) up?.destroy() // the client hung up
    })
    req.on('error', () => up?.destroy())
    res.on('error', () => up?.destroy())
    const { first, direct } = this.targets(listener, req)

    const send = (t: Target, otherwise: Target | null): void => {
      tap?.route(otherwise ? 'headroom' : 'direct')
      const upstream = this.open(t, req, false)
      up = upstream
      // The body waits for the connection, so that it is still whole when the compressor refuses it.
      upstream.once('socket', (s: Socket) => {
        const start = (): void => {
          if (tap) req.on('data', tap.request).once('end', tap.requestEnd)
          req.pipe(upstream)
        }
        if (s.connecting) s.once('connect', start)
        else start()
      })
      upstream.on('response', (answer) => guarded(() => {
        answer.on('error', () => res.destroy()) // cut off: the client must not take it for a whole answer
        res.writeHead(answer.statusCode ?? 502, answer.statusMessage, passedOn(answer.rawHeaders, null))
        res.flushHeaders()
        tap?.answer(answer.statusCode ?? 502, answer.headers)
        if (tap) answer.on('data', tap.response)
        answer.pipe(res)
      }, () => { upstream.destroy(); res.destroy() }))
      upstream.on('error', (err: NodeJS.ErrnoException) => {
        if (res.destroyed) return
        if (otherwise && refused(err)) {
          this.deps.log(`compressor refused the connection; ${listener} request sent straight to the provider`)
          return send(otherwise, null)
        }
        this.deps.log(`${t.host}: ${err.message}`)
        if (res.headersSent) res.destroy()
        else {
          const text = `AI Desktop Proxy could not reach ${t.host}\n`
          tap?.failed(502, text)
          res.writeHead(502, { 'content-type': 'text/plain' }).end(text)
        }
      })
    }
    guarded(() => send(first, direct), () => res.destroy())
  }

  private upgrade(listener: Listener, req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.answering++
    let up: ClientRequest | null = null
    let upSocket: Duplex | null = null
    const tap = this.deps.agents?.socket(listener, req) ?? null
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      this.answering--
      tap?.close()
      up?.destroy()
      if (!upSocket?.writableEnded) upSocket?.destroy()
    })
    const { first, direct } = this.targets(listener, req)

    const answerHead = (answer: IncomingMessage, upgraded: boolean): string => {
      const h = passedOn(answer.rawHeaders, null, upgraded)
      let text = `HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}\r\n`
      for (let i = 0; i < h.length; i += 2) {
        // The body below is already taken out of its chunks; closing the connection ends it.
        if (upgraded || h[i].toLowerCase() !== 'transfer-encoding') text += `${h[i]}: ${h[i + 1]}\r\n`
      }
      return `${text}${upgraded ? '' : 'Connection: close\r\n'}\r\n`
    }
    const send = (t: Target, otherwise: Target | null): void => {
      tap?.route(otherwise ? 'headroom' : 'direct')
      const upstream = this.open(t, req, true)
      up = upstream
      upstream.on('upgrade', (answer, other, otherHead) => {
        upSocket = other
        other.on('error', () => socket.destroy())
        other.once('close', () => socket.destroy())
        if (socket.destroyed) return void other.destroy()
        socket.write(Buffer.from(answerHead(answer, true), 'latin1'))
        if (otherHead.length) socket.write(otherHead)
        if (head.length) other.write(head)
        if (tap) {
          tap.provider(otherHead)
          tap.client(head)
          other.on('data', tap.provider)
          socket.on('data', tap.client)
        }
        other.pipe(socket)
        socket.pipe(other, { end: false })
        // A WebSocket has no half-open state: once the client is gone, so is the provider's side, after the last bytes.
        socket.once('end', () => other.end(() => other.destroy()))
      })
      // Refused as a WebSocket, e.g. an expired login: the client gets that answer.
      upstream.on('response', (answer) => {
        answer.on('error', () => socket.destroy())
        tap?.refused(answer.statusCode ?? 502)
        socket.write(Buffer.from(answerHead(answer, false), 'latin1'))
        answer.pipe(socket)
      })
      upstream.on('error', (err: NodeJS.ErrnoException) => {
        if (socket.destroyed) return
        if (otherwise && refused(err)) return send(otherwise, null)
        this.deps.log(`${t.host}: ${err.message}`)
        tap?.refused(502)
        socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      })
      upstream.end()
    }
    guarded(() => send(first, direct), () => socket.destroy())
  }
}
