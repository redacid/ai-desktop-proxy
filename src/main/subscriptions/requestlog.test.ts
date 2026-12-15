import { afterEach, describe, expect, it } from 'vitest'
import type { Answer } from './cli'
import { clip, MAX_AGE_MS, MAX_BODY_CHARS, MAX_ENTRIES, noteRoute, RequestLog } from './requestlog'
import { ApiServer, type AnswerFn } from './server'

const KEY = 'adp-test-key'
let server: ApiServer | null = null
afterEach(async () => {
  await server?.stop()
  server = null
})

const done = (text: string): Answer => ({ text, usage: { inputTokens: 7, outputTokens: 4 }, finish: 'stop' })

describe('RequestLog', () => {
  it('keeps nothing while off, forgets everything when turned off, and keeps only recent requests', () => {
    let now = Date.parse('2026-12-15T12:00:00Z')
    const log = new RequestLog(() => now)
    expect(log.begin('GET', '/v1/models', null)).toBeNull()
    log.enabled = true
    for (let i = 0; i < MAX_ENTRIES + 5; i++) log.begin('GET', `/v1/${i}`, null)
    expect(log.list()).toHaveLength(MAX_ENTRIES)
    expect(log.list()[0].path).toBe(`/v1/${MAX_ENTRIES + 4}`)
    now += MAX_AGE_MS + 1
    expect(log.list()).toEqual([])
    log.begin('GET', '/v1/models', null)
    log.enabled = false
    log.enabled = true
    expect(log.list()).toEqual([])
  })

  it('notes the route only inside a logged request, and cuts long bodies', () => {
    const log = new RequestLog()
    log.enabled = true
    const entry = log.begin('POST', '/v1/messages', null)!
    noteRoute('outside', 'direct')
    log.run(entry, () => noteRoute('gpt-6-luna', 'proxy'))
    expect(log.list()[0]).toMatchObject({ ranModel: 'gpt-6-luna', via: 'proxy' })
    expect(clip('', 'x'.repeat(MAX_BODY_CHARS + 10))).toHaveLength(MAX_BODY_CHARS)
    expect(clip('ab', 'cd')).toBe('abcd')
  })
})

describe('ApiServer request log', () => {
  async function start(answer: AnswerFn): Promise<string> {
    server = new ApiServer({ key: () => KEY, answer, models: async () => [{ id: 'claude', owner: 'claude' }] })
    await server.start(0)
    return `http://127.0.0.1:${server.port}/v1`
  }

  it('records the request, where it went and the answer, without the key', async () => {
    const url = await start(async (_id, model) => {
      noteRoute(model || 'sonnet', 'direct')
      return done('Hi there')
    })
    server!.log.enabled = true
    const body = { model: 'claude/opus', messages: [{ role: 'user', content: 'Hello' }] }
    const res = await fetch(`${url}/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', 'user-agent': 'test-client/1.0' },
      body: JSON.stringify(body)
    })
    expect(res.status).toBe(200)
    await res.text()
    await new Promise((r) => setTimeout(r, 20))
    const [entry] = server!.log.list()
    expect(entry).toMatchObject({
      method: 'POST', path: '/v1/chat/completions', client: 'test-client/1.0', model: 'claude/opus', subscription: 'claude',
      ranModel: 'opus', via: 'direct', stream: false, status: 200, finish: 'stop', inputTokens: 7, outputTokens: 4
    })
    expect(JSON.parse(entry.request)).toEqual(body)
    expect(entry.response).toContain('Hi there')
    expect(entry.ms).toBeGreaterThanOrEqual(0)
    expect(JSON.stringify(entry)).not.toContain(KEY)
  })

  it('records refused requests and leaves out the docs', async () => {
    const url = await start(async () => done(''))
    server!.log.enabled = true
    await (await fetch(`${url}/models`)).text()
    await (await fetch(`${url.replace(/\/v1$/, '')}/openapi.json`)).text()
    await new Promise((r) => setTimeout(r, 20))
    const list = server!.log.list()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ path: '/v1/models', status: 401 })
    expect(list[0].response).toContain('Missing or wrong API key')
  })
})
