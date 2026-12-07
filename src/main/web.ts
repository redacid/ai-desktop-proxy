import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { extname, join, normalize, sep } from 'node:path'
import { IPC, type CheckProgress, type ConfirmRequest } from '@shared/ipc'
import type { Handler } from './core'

/**
 * The web interface of the server build: the same React renderer the desktop window shows, with `window.api`
 * carried over HTTP instead of Electron IPC. `POST /rpc/<channel>` takes the arguments as a JSON array and answers
 * `{ result }` or `{ error }`; `GET /events` is a server-sent event stream with the push channels
 * (`status:changed`, `api:changed`, …) and the confirmations the main process would show as native dialogs.
 *
 * Everything but /healthz and the login page needs a session from the password (unless auth is off), because the
 * interface can install programs and log subscriptions in and out.
 */

const MAX_BODY = 1024 * 1024
const SESSION_MS = 7 * 24 * 60 * 60_000
const CONFIRM_MS = 10 * 60_000
const COOKIE = 'adp_session'
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json'
}

export interface WebOptions {
  /** Built renderer (out/renderer). */
  rendererDir: string
  handlers: Record<string, Handler>
  /** Password for the login page; null turns authentication off (only behind something that does it). */
  password: string | null
  /**
   * Host names the interface answers besides 127.0.0.1, localhost and [::1] (ingress and Service names), any port.
   * Others get 421, so a page cannot reach the interface by pointing its own domain at it (DNS rebinding).
   */
  allowedHosts?: string[]
}

/** The Host header names this machine or one of the allowed names, with any port. */
export function webHostAllowed(host: string | undefined, extra: string[] = []): boolean {
  if (!host) return false
  const name = host.toLowerCase().replace(/:\d+$/, '')
  return ['127.0.0.1', 'localhost', '[::1]', ...extra.map((e) => e.toLowerCase())].includes(name)
}

const digest = (s: string): Buffer => createHash('sha256').update(s).digest()
/** Constant-time comparison of a typed password with the configured one. */
export const passwordMatches = (given: string, wanted: string): boolean => timingSafeEqual(digest(given), digest(wanted))

function cookieValue(req: IncomingMessage, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return v.join('=')
  }
  return null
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

function send(res: ServerResponse, status: number, body: string | Buffer, type: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body), 'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY', 'referrer-policy': 'same-origin', 'cache-control': 'no-store', ...headers })
  res.end(body)
}
const json = (res: ServerResponse, status: number, data: unknown): void => send(res, status, JSON.stringify(data), 'application/json')

const escapeHtml = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

function loginPage(error: string | null): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>AI Desktop Proxy</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font:15px system-ui,sans-serif;background:#111418;color:#e6e6e6;display:grid;place-items:center;height:100vh;margin:0}
form{background:#1b1f24;padding:28px;border-radius:10px;display:grid;gap:12px;min-width:280px}
input,button{font:inherit;padding:8px 10px;border-radius:6px;border:1px solid #3a414a;background:#111418;color:inherit}
button{background:#2f6fde;border-color:#2f6fde;cursor:pointer}.e{color:#ff7b72}</style></head>
<body><form method="post" action="/login"><strong>AI Desktop Proxy</strong>
<label>Password <input type="password" name="password" autofocus required autocomplete="current-password"></label>
${error ? `<span class="e">${escapeHtml(error)}</span>` : ''}<button type="submit">Sign in</button></form></body></html>`
}
const LOGIN_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"

export class WebServer {
  private server: Server | null = null
  private readonly sessions = new Map<string, number>()
  private readonly streams = new Set<ServerResponse>()
  private readonly pending = new Map<string, { resolve: (ok: boolean) => void; timer: NodeJS.Timeout }>()

  constructor(private readonly opts: WebOptions) {}

  get port(): number | null {
    const a = this.server?.address()
    return a && typeof a === 'object' ? a.port : null
  }

  async start(port: number, host: string): Promise<void> {
    const server = createServer((req, res) => void this.handle(req, res).catch((err) => {
      if (!res.headersSent) json(res, 500, { error: (err as Error).message })
      else res.end()
    }))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => { server.off('error', reject); resolve() })
    })
    this.server = server
  }

  async stop(): Promise<void> {
    for (const { resolve, timer } of this.pending.values()) { clearTimeout(timer); resolve(false) }
    this.pending.clear()
    for (const s of this.streams) s.end()
    const server = this.server
    this.server = null
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  /** Sends one push channel to every open interface. */
  broadcast(channel: string, data: unknown): void {
    const frame = `event: message\ndata: ${JSON.stringify({ channel, data })}\n\n`
    for (const s of this.streams) s.write(frame)
  }

  /**
   * Asks in the browser what the desktop asks in a native dialog. Without an open interface, or unanswered for ten
   * minutes, the answer is no: nothing that needs a confirmation runs unconfirmed.
   */
  confirm(message: string, detail: string, ok: string): Promise<boolean> {
    if (!this.streams.size) return Promise.resolve(false)
    const id = randomUUID()
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.answer(id, false), CONFIRM_MS)
      this.pending.set(id, { resolve, timer })
      const request: ConfirmRequest = { id, message, detail, ok }
      this.broadcast(IPC.confirmRequest, request)
    })
  }

  private answer(id: string, ok: boolean): void {
    const p = this.pending.get(id)
    if (!p) return
    this.pending.delete(id)
    clearTimeout(p.timer)
    p.resolve(ok)
    // Other open tabs close the same question.
    this.broadcast(IPC.confirmRequest, { id, closed: true })
  }

  private authorized(req: IncomingMessage): boolean {
    if (this.opts.password === null) return true
    const sid = cookieValue(req, COOKIE)
    const until = sid ? this.sessions.get(sid) : undefined
    if (!sid || !until) return false
    if (until < Date.now()) { this.sessions.delete(sid); return false }
    return true
  }

  /** Cross-site requests are refused: a browser always sends Origin with a POST, and it must be this host. */
  private sameOrigin(req: IncomingMessage): boolean {
    const origin = req.headers.origin
    if (!origin) return true
    try {
      return new URL(origin).host === req.headers.host
    } catch {
      return false
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0]
    // Probes come by the pod's IP; the answer says nothing.
    if (path === '/healthz') return send(res, 200, 'ok', 'text/plain')
    if (!webHostAllowed(req.headers.host, this.opts.allowedHosts)) return json(res, 421, { error: 'unknown host name' })
    if (req.method === 'POST' && !this.sameOrigin(req)) return json(res, 403, { error: 'cross-site request refused' })

    if (this.opts.password !== null && path === '/login') {
      if (req.method === 'POST') return this.login(req, res)
      return send(res, 200, loginPage(null), 'text/html; charset=utf-8', { 'content-security-policy': LOGIN_CSP })
    }
    if (path === '/logout' && req.method === 'POST') {
      const sid = cookieValue(req, COOKIE)
      if (sid) this.sessions.delete(sid)
      return send(res, 303, '', 'text/plain', { location: '/login', 'set-cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict` })
    }
    if (!this.authorized(req)) {
      if (req.method === 'GET' && !path.startsWith('/rpc/') && path !== '/events') return send(res, 303, '', 'text/plain', { location: '/login' })
      return json(res, 401, { error: 'not signed in' })
    }

    if (path === '/events' && req.method === 'GET') return this.events(req, res)
    if (path.startsWith('/rpc/') && req.method === 'POST') return this.rpc(decodeURIComponent(path.slice(5)), req, res)
    if (req.method === 'GET') return this.file(path, res)
    return json(res, 405, { error: 'method not allowed' })
  }

  private async login(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const password = new URLSearchParams(await readBody(req)).get('password') ?? ''
    if (!passwordMatches(password, this.opts.password!)) {
      // Slows down guessing; the password should be long and random anyway.
      await new Promise((r) => setTimeout(r, 1000))
      return send(res, 401, loginPage('Wrong password'), 'text/html; charset=utf-8', { 'content-security-policy': LOGIN_CSP })
    }
    const now = Date.now()
    for (const [sid, until] of this.sessions) if (until < now) this.sessions.delete(sid)
    const sid = randomBytes(32).toString('base64url')
    this.sessions.set(sid, now + SESSION_MS)
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''
    send(res, 303, '', 'text/plain', {
      location: '/',
      'set-cookie': `${COOKIE}=${sid}; Path=/; Max-Age=${SESSION_MS / 1000}; HttpOnly; SameSite=Strict${secure}`
    })
  }

  private events(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' })
    res.write(': connected\n\n')
    this.streams.add(res)
    // Proxies close quiet connections; a comment every 25 s keeps the stream open.
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000)
    req.on('close', () => { clearInterval(ping); this.streams.delete(res) })
  }

  private async rpc(channel: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) return json(res, 415, { error: 'send application/json' })
    let args: unknown
    try {
      args = JSON.parse((await readBody(req)) || '[]')
    } catch {
      return json(res, 400, { error: 'body must be a JSON array of arguments' })
    }
    if (!Array.isArray(args)) return json(res, 400, { error: 'body must be a JSON array of arguments' })
    if (channel === IPC.confirmAnswer) {
      this.answer(String(args[0]), args[1] === true)
      return json(res, 200, { result: null })
    }
    const handler = Object.hasOwn(this.opts.handlers, channel) ? this.opts.handlers[channel] : undefined
    if (!handler) return json(res, 404, { error: `unknown channel ${channel}` })
    const progress = (p: CheckProgress): void => this.broadcast(IPC.checkProgress, p)
    try {
      json(res, 200, { result: (await handler({ progress }, ...(args as never[]))) ?? null })
    } catch (err) {
      json(res, 200, { error: (err as Error).message })
    }
  }

  private async file(path: string, res: ServerResponse): Promise<void> {
    const root = normalize(this.opts.rendererDir)
    const target = normalize(join(root, decodeURIComponent(path)))
    if (target !== root && !target.startsWith(root + sep)) return json(res, 404, { error: 'not found' })
    let file = target
    const stat = await fs.stat(file).catch(() => null)
    // Anything that is not a built file is the app itself (index.html).
    if (!stat?.isFile()) file = join(root, 'index.html')
    const body = await fs.readFile(file)
    // Hashed assets can be cached; index.html must not be, so a new image is picked up.
    const cache = file.includes(`${sep}assets${sep}`) ? 'public, max-age=31536000, immutable' : 'no-store'
    send(res, 200, body, TYPES[extname(file)] ?? 'application/octet-stream', { 'cache-control': cache })
  }
}
