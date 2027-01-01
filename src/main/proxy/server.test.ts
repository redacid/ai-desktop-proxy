import { createHash, randomBytes } from 'node:crypto'
import { createServer, request, type IncomingMessage, type Server } from 'node:http'
import { connect as netConnect, createServer as createTcp, type AddressInfo, type Socket } from 'node:net'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import { afterEach, describe, expect, it } from 'vitest'
import { createAuthority } from './ca'
import { ProxyServer } from './server'

const ca = createAuthority(['api.anthropic.com'])
const cleanup: (() => unknown)[] = []
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f() })

async function listen(server: Server | ReturnType<typeof createTcp>): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  cleanup.push(() => { (server as Server).closeAllConnections?.(); server.close() })
  return (server.address() as AddressInfo).port
}

interface Seen { method?: string; url?: string; headers: IncomingMessage['headers']; raw: string[]; body: string }
/** A provider that echoes what it was sent. */
async function echo(name = 'provider'): Promise<{ port: number; seen: Seen[] }> {
  const seen: Seen[] = []
  const port = await listen(createServer((req, res) => {
    const parts: Buffer[] = []
    req.on('data', (d: Buffer) => parts.push(d)).on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, raw: req.rawHeaders, body: Buffer.concat(parts).toString() })
      res.writeHead(201, [['X-From', name], ['Set-Cookie', 'a=1'], ['Set-Cookie', 'b=2']]).end(name)
    })
  }))
  return { port, seen }
}

async function start(provider: number, compressor: number | null = null): Promise<{ claude: number; codex: number; server: ProxyServer; log: string[] }> {
  const log: string[] = []
  const server = new ProxyServer({
    authority: ca, compressor: () => (compressor ? `http://127.0.0.1:${compressor}` : null), log: (l) => log.push(l),
    provider: (t) => ({ ...t, tls: false, host: '127.0.0.1', port: provider })
  })
  await server.listen(0, 0)
  cleanup.push(() => server.close())
  const [claude, codex] = server.ports
  return { claude, codex, server, log }
}

async function tunnel(port: number, host: string): Promise<{ socket: Socket; status: string }> {
  const socket = netConnect(port, '127.0.0.1')
  cleanup.push(() => socket.destroy())
  socket.on('error', () => {})
  socket.write(`CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n\r\n`)
  const head = await new Promise<string>((r) => socket.once('data', (d) => r(d.toString())))
  return { socket, status: head.split('\r\n')[0] }
}

async function secure(port: number, trusted = ca.cert): Promise<TLSSocket> {
  const { socket } = await tunnel(port, 'api.anthropic.com:443')
  return new Promise((resolve, reject) => {
    const tls = tlsConnect({ socket, servername: 'api.anthropic.com', ca: trusted }, () => resolve(tls))
    tls.on('error', reject)
  })
}

const text = (res: IncomingMessage): Promise<string> => new Promise((resolve, reject) => {
  let s = ''
  res.on('data', (d) => (s += d)).on('end', () => resolve(s)).on('error', reject)
})
function call(port: number, path: string, o: { method?: string; headers?: Record<string, string>; body?: string; tls?: TLSSocket } = {}): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, method: o.method ?? 'POST', headers: o.headers, ...(o.tls ? { createConnection: () => o.tls! } : {}) }, resolve)
      .on('error', reject).end(o.body)
  })
}

describe('built-in proxy', () => {
  it('decrypts api.anthropic.com and passes request and answer on', async () => {
    const provider = await echo()
    const p = await start(provider.port)
    const res = await call(0, '/v1/messages?beta=true', {
      tls: await secure(p.claude), body: '{"a":1}', headers: { Host: 'api.anthropic.com', Authorization: 'Bearer t', 'Proxy-Connection': 'keep-alive', 'X-Case': 'Kept' }
    })
    expect(await text(res)).toBe('provider')
    expect(res.statusCode).toBe(201)
    expect(res.headers['set-cookie']).toEqual(['a=1', 'b=2'])
    expect(provider.seen[0]).toMatchObject({ method: 'POST', url: '/v1/messages?beta=true', body: '{"a":1}', headers: { host: 'api.anthropic.com', authorization: 'Bearer t' } })
    expect(provider.seen[0].headers).not.toHaveProperty('proxy-connection')
    expect(provider.seen[0].raw).toContain('X-Case')
    expect(p.log.join()).not.toContain('Bearer')
  })

  it('keeps serving after a client that does not trust our authority', async () => {
    const p = await start((await echo()).port)
    await expect(secure(p.claude, createAuthority(['api.anthropic.com']).cert)).rejects.toThrow()
    const res = await call(0, '/v1/messages', { tls: await secure(p.claude) })
    expect(res.statusCode).toBe(201)
  })

  it('tunnels other hosts without looking inside, and is no open HTTP proxy', async () => {
    const tcp = await listen(createTcp((s) => s.on('data', (d) => s.write(`raw:${d}`)).on('error', () => {})))
    const p = await start((await echo()).port)
    const { socket, status } = await tunnel(p.claude, `127.0.0.1:${tcp}`)
    expect(status).toContain('200')
    socket.write('hello')
    expect(await new Promise((r) => socket.once('data', (d) => r(d.toString())))).toBe('raw:hello')
    expect((await tunnel(p.claude, '127.0.0.1:1')).status).toContain('502')
    for (const bad of ['nonsense', 'example.com:99999', 'example.com:0']) expect((await tunnel(p.claude, bad)).status).toContain('400')
    expect((await call(p.claude, 'http://example.com/', { method: 'GET' })).statusCode).toBe(405)
  })

  it('uses the compressor while it is healthy, and the provider at once when it refuses', async () => {
    const [provider, compressor] = [await echo('provider'), await echo('compressor')]
    const p = await start(provider.port, compressor.port)
    expect(await text(await call(p.codex, '/v1/responses', { body: 'x', headers: { 'ChatGPT-Account-Id': 'acc' } }))).toBe('compressor')
    expect(compressor.seen[0]).toMatchObject({ url: '/v1/responses', headers: { host: 'api.openai.com' } })

    const gone = await listen(createTcp())
    await cleanup.pop()!()
    const q = await start(provider.port, gone)
    const body = 'y'.repeat(300_000)
    expect(await text(await call(q.codex, '/v1/responses', { body, headers: { 'ChatGPT-Account-Id': 'acc' } }))).toBe('provider')
    expect(provider.seen[0]).toMatchObject({ url: '/backend-api/codex/responses', headers: { host: 'chatgpt.com' } })
    expect(provider.seen[0].body).toBe(body)
  })

  it('takes Codex requests under a local name only', async () => {
    const provider = await echo()
    const p = await start(provider.port)
    expect((await call(p.codex, '/v1/models', { method: 'GET', headers: { Host: 'evil.example' } })).statusCode).toBe(403)
    expect(provider.seen).toHaveLength(0)
  })

  it('streams the answer as it comes and stops the provider when the client hangs up', async () => {
    let closed!: () => void
    const hungUp = new Promise<void>((r) => (closed = r))
    const port = await listen(createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: 1\n\n')
      res.on('close', closed)
    }))
    const p = await start(port)
    const res = await call(p.codex, '/v1/responses')
    expect(await new Promise((r) => res.once('data', (d) => r(d.toString())))).toBe('data: 1\n\n')
    expect(p.server.active).toBe(1)
    res.on('error', () => {})
    res.destroy()
    await hungUp
    await expect.poll(() => p.server.active).toBe(0)
  })

  it('cuts the answer when the provider does, and answers 502 when there is none', async () => {
    const port = await listen(createServer((_req, res) => {
      res.writeHead(200, { 'content-length': '100' })
      res.write('part', () => res.destroy())
    }))
    const p = await start(port)
    await expect(text(await call(p.codex, '/v1/responses'))).rejects.toThrow()
    const q = await start(1)
    expect((await call(q.codex, '/v1/responses')).statusCode).toBe(502)
    expect(q.server.active).toBe(0)
  })

  it('survives an answer Node will not pass on', async () => {
    const port = await listen(createTcp((s) => s.on('error', () => {}).once('data', () => s.end('HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n'))))
    const p = await start(port)
    await expect(call(p.codex, '/v1/responses')).rejects.toThrow()
    await expect.poll(() => p.server.active).toBe(0)
  })

  it('passes WebSockets both ways, and the answer of a refused one', async () => {
    const upstream = createServer()
    upstream.on('upgrade', (req: IncomingMessage, s: Socket) => {
      s.on('error', () => {})
      if (!req.headers.authorization) return void s.end('HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nlogin\r\n0\r\n\r\n')
      const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\nfirst`)
      s.on('data', (d) => s.write(`${req.url}:${d}`))
    })
    const p = await start(await listen(upstream))
    const open = (headers: Record<string, string>): Promise<{ status?: number; socket?: Socket; head?: string; res?: IncomingMessage }> => new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: p.codex, path: '/v1/responses', headers: {
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'), ...headers } })
      req.on('upgrade', (r, socket, head) => resolve({ status: r.statusCode, socket: socket as Socket, head: head.toString() }))
      req.on('response', (res) => resolve({ status: res.statusCode, res }))
      req.on('error', reject)
      req.end()
    })
    const ws = await open({ Authorization: 'Bearer t', 'ChatGPT-Account-Id': 'acc' })
    expect(ws.status).toBe(101)
    const first = ws.head || await new Promise((r) => ws.socket!.once('data', (d) => r(d.toString())))
    expect(first).toBe('first')
    ws.socket!.write('ping')
    expect(await new Promise((r) => ws.socket!.once('data', (d) => r(d.toString())))).toBe('/backend-api/codex/responses:ping')
    expect(p.server.active).toBe(1)
    ws.socket!.destroy()
    await expect.poll(() => p.server.active).toBe(0)

    const refused = await open({})
    expect(refused.status).toBe(401)
    expect(await text(refused.res!)).toBe('login')
  })

  it('closes connections, after waiting for answers when asked to', async () => {
    const port = await listen(createServer((_req, res) => void setTimeout(() => res.end('done'), 150)))
    const p = await start(port)
    const answer = call(p.codex, '/v1/responses').then(text)
    await expect.poll(() => p.server.active).toBe(1)
    await p.server.close(5_000)
    expect(await answer).toBe('done')
    await expect.poll(() => p.server.connections).toBe(0)
    await expect(call(p.codex, '/')).rejects.toThrow()
  })
})
