import { randomBytes } from 'node:crypto'
import { createServer, request, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { createAuthority } from './ca'
import { ProxyServer } from './server'
import { AgentLog, FrameReader } from './tap'

const ca = createAuthority(['api.anthropic.com'])
const cleanup: (() => unknown)[] = []
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f() })

/** A WebSocket frame, masked as a client's must be. */
function frame(text: string, o: { masked?: boolean; opcode?: number; fin?: boolean } = {}): Buffer {
  const body = Buffer.from(text)
  const size = body.length < 126 ? Buffer.from([body.length]) : body.length < 65536 ? Buffer.from([126, body.length >> 8, body.length & 255])
    : Buffer.concat([Buffer.from([127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(body.length)); return b })()])
  const first = Buffer.from([(o.fin === false ? 0 : 0x80) | (o.opcode ?? 1)])
  if (!o.masked) return Buffer.concat([first, size, body])
  const mask = randomBytes(4)
  size[0] |= 0x80
  return Buffer.concat([first, size, mask, body.map((b, i) => b ^ mask[i % 4])])
}

describe('FrameReader', () => {
  it('reads messages split at any byte, in parts, masked, with control frames between', () => {
    const long = 'ї'.repeat(40_000)
    const bytes = Buffer.concat([
      frame('one', { masked: true }), frame('x'.repeat(300)), frame('tw', { fin: false }), frame('ping', { opcode: 9 }),
      frame('o', { opcode: 0 }), frame(''), frame('binary', { opcode: 2 }), frame(long, { masked: true })
    ])
    for (const step of [1, 7, 1000, bytes.length]) {
      const seen: string[] = []
      const reader = new FrameReader(() => true, (t) => seen.push(t))
      for (let i = 0; i < bytes.length; i += step) reader.write(bytes.subarray(i, i + step))
      expect(seen).toEqual(['one', 'x'.repeat(300), 'two', '', long])
    }
  })

  it('keeps its place while nobody wants the text', () => {
    let wanted = false
    const seen: string[] = []
    const reader = new FrameReader(() => wanted, (t) => seen.push(t))
    const bytes = frame('skipped')
    reader.write(bytes.subarray(0, 5))
    wanted = true
    reader.write(Buffer.concat([bytes.subarray(5), frame('read')]))
    expect(seen).toEqual(['read'])
  })
})

describe('log of the agents\' requests', () => {
  async function start(upstream: Server, on = true): Promise<{ port: number; agents: AgentLog }> {
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()))
    const agents = new AgentLog()
    agents.log.enabled = on
    const proxy = new ProxyServer({
      authority: ca, compressor: () => null, log: () => {}, agents,
      provider: (t) => ({ ...t, tls: false, host: '127.0.0.1', port: (upstream.address() as AddressInfo).port })
    })
    await proxy.listen(0, 0)
    cleanup.push(() => { upstream.closeAllConnections(); upstream.close() }, () => proxy.close())
    return { port: proxy.ports[1], agents }
  }
  const sse = (events: object[]): string => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')
  const answerEvents = [
    { type: 'response.created', response: { id: 'resp_2', model: 'gpt-x' } },
    { type: 'response.output_item.done', item: { type: 'function_call', name: 'shell' } },
    { type: 'response.completed', response: { id: 'resp_2', model: 'gpt-x', usage: { input_tokens: 900, output_tokens: 12 } } }
  ]
  const headers = { authorization: 'Bearer secret-token', 'chatgpt-account-id': 'secret-account', 'user-agent': 'codex_cli/1', 'content-type': 'application/json' }

  it('reads requests and compressed answers, and passes both on unchanged', async () => {
    for (const [encoding, pack] of [['', (b: Buffer) => b], ['gzip', gzipSync], ['br', brotliCompressSync]] as const) {
      const packed = pack(Buffer.from(sse(answerEvents)))
      let got = Buffer.alloc(0)
      const p = await start(createServer((req, res) => {
        const parts: Buffer[] = []
        req.on('data', (d: Buffer) => parts.push(d)).on('end', () => {
          got = Buffer.concat(parts)
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', ...(encoding ? { 'content-encoding': encoding } : {}) })
          res.write(packed.subarray(0, 20))
          setTimeout(() => res.end(packed.subarray(20)), 5)
        })
      }))
      const sent = pack(Buffer.from(JSON.stringify({ model: 'gpt-x', stream: true, tools: [{}, {}], previous_response_id: 'resp_1', input: 'привіт' })))
      const back = await new Promise<Buffer>((resolve, reject) => {
        request({ host: '127.0.0.1', port: p.port, path: '/v1/responses', method: 'POST', headers: { ...headers, ...(encoding ? { 'content-encoding': encoding } : {}) } }, (res) => {
          const parts: Buffer[] = []
          res.on('data', (d: Buffer) => parts.push(d)).on('end', () => resolve(Buffer.concat(parts)))
        }).on('error', reject).end(sent)
      })
      expect(back.equals(packed)).toBe(true)
      expect(got.equals(sent)).toBe(true)
      await expect.poll(() => p.agents.log.list()[0]?.finish).toBe('completed')
      const [entry] = p.agents.log.list()
      expect(entry).toMatchObject({
        source: 'codex', path: '/v1/responses', client: 'codex_cli/1', model: 'gpt-x', ranModel: 'gpt-x', via: 'direct', stream: true, tools: 2, status: 200,
        continues: 'resp_1', answerId: 'resp_2', toolCalls: ['shell'], inputTokens: 900, outputTokens: 12, response: sse(answerEvents)
      })
      expect(entry.request).toContain('привіт')
      expect(entry.ms).not.toBeNull()
      expect(JSON.stringify(p.agents.log.list())).not.toMatch(/secret/)
    }
  })

  it('logs model requests only, nothing while off, and survives bodies that are not what they say', async () => {
    const upstream = createServer((req, res) => void req.resume().on('end', () => res.writeHead(429, { 'content-type': 'application/json', 'content-encoding': 'gzip' }).end('not gzip')))
    const p = await start(upstream)
    const post = (path: string): Promise<number> => new Promise((resolve, reject) => {
      request({ host: '127.0.0.1', port: p.port, path, method: 'POST', headers }, (res) => { res.resume().on('end', () => resolve(res.statusCode!)) }).on('error', reject).end('{broken')
    })
    expect(await post('/v1/analytics')).toBe(429)
    expect(p.agents.log.list()).toEqual([])
    expect(await post('/v1/responses?x=1')).toBe(429)
    await expect.poll(() => p.agents.log.list()[0]?.ms).not.toBeNull()
    expect(p.agents.log.list()[0]).toMatchObject({ status: 429, request: '{broken', model: null })
    p.agents.log.enabled = false
    expect(await post('/v1/responses')).toBe(429)
    p.agents.log.enabled = true
    expect(p.agents.log.list()).toEqual([])
  })

  it('takes no harm from odd encodings, packed gigabytes or huge names', async () => {
    const name = 'n'.repeat(100_000)
    const calls = Array.from({ length: 300 }, () => ({ type: 'response.output_item.done', item: { type: 'function_call', name } }))
    const p = await start(createServer((req, res) => void req.resume().on('end', () => res.writeHead(200, { 'content-type': 'text/event-stream' }).end(sse(calls)))))
    const post = (encoding: string, body: Buffer): Promise<number> => new Promise((resolve, reject) => {
      request({ host: '127.0.0.1', port: p.port, path: '/v1/responses', method: 'POST', headers: { ...headers, 'content-encoding': encoding } },
        (res) => { res.resume().on('end', () => resolve(res.statusCode!)) }).on('error', reject).end(body)
    })
    for (const encoding of ['constructor', '__proto__', 'toString']) expect(await post(encoding, Buffer.from('{}'))).toBe(200)
    expect(p.agents.log.list()[0].request).toBe('(tostring body, not readable here)')

    expect(await post('identity', Buffer.from(JSON.stringify({ model: name, previous_response_id: name })))).toBe(200)
    await expect.poll(() => p.agents.log.list()[0].ms).not.toBeNull()
    const { request: _q, response: _r, ...rest } = p.agents.log.list()[0]
    expect(rest).toMatchObject({ model: 'n'.repeat(200), continues: 'n'.repeat(200) })
    expect(JSON.stringify(rest).length).toBeLessThan(60_000)

    expect(await post('gzip', gzipSync(Buffer.alloc(100 * 1024 * 1024)))).toBe(200)
    await expect.poll(() => p.agents.log.list()[0].requestChars).toBeGreaterThan(50 * 1024 * 1024)
    await new Promise((r) => setTimeout(r, 200))
    expect(p.agents.log.list()[0].requestChars).toBeLessThanOrEqual(64 * 1024 * 1024)
  })

  it('makes an entry of each request on a WebSocket, also when turned on later', async () => {
    const upstream = createServer()
    let offered: string | undefined
    upstream.on('upgrade', (req: IncomingMessage, s: Socket) => {
      offered = req.headers['sec-websocket-extensions'] as string | undefined
      s.on('error', () => {})
      s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
      const reader = new FrameReader(() => true, (text) => {
        const ask = JSON.parse(text)
        if (ask.fail) s.write(frame(JSON.stringify({ type: 'error', status: 429, error: { type: 'usage_limit_reached' } })))
        else for (const e of answerEvents) s.write(frame(JSON.stringify(e)))
      })
      s.on('data', (d) => reader.write(d))
    })
    const p = await start(upstream, false)
    const socket = await new Promise<Socket>((resolve, reject) => {
      request({ host: '127.0.0.1', port: p.port, path: '/v1/responses', headers: {
        ...headers, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'a', 'Sec-WebSocket-Extensions': 'permessage-deflate' } })
        .on('upgrade', (_r, s) => resolve(s as Socket)).on('error', reject).end()
    })
    cleanup.push(() => socket.destroy())
    let back = 0
    socket.on('data', () => back++)
    const ask = (o: object): void => void socket.write(frame(JSON.stringify({ type: 'response.create', model: 'gpt-x', ...o }), { masked: true }))
    ask({})
    await expect.poll(() => back).toBeGreaterThan(0)
    expect(offered).toBeUndefined()
    expect(p.agents.log.list()).toEqual([])

    p.agents.log.enabled = true
    ask({ previous_response_id: 'resp_2' })
    await expect.poll(() => p.agents.log.list()[0]?.finish).toBe('completed')
    ask({ fail: true })
    await expect.poll(() => p.agents.log.list()[0]?.finish).toBe('failed')
    const [failed, done] = p.agents.log.list()
    expect(done).toMatchObject({ method: 'WS', status: 200, continues: 'resp_2', inputTokens: 900, toolCalls: ['shell'] })
    expect(failed).toMatchObject({ status: 429, continues: null })
    expect(JSON.stringify([failed, done])).not.toMatch(/secret/)
    ask({ fail: false, hang: true })
  })
})
