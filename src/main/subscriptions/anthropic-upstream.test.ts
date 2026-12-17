import { EventEmitter } from 'node:events'
import type { RequestOptions } from 'node:https'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiServer } from './server'

const upstream = vi.hoisted(() => vi.fn())
vi.mock('node:https', () => ({ request: upstream }))

const answer = vi.fn(async () => ({ text: 'subscription answer', usage: { inputTokens: 0, outputTokens: 0 }, finish: 'stop' as const }))
const auth = { authorization: 'Bearer adp-test-key', 'content-type': 'application/json' }
const native = { 'content-type': 'application/json', 'x-adp-api-key': 'adp-test-key', authorization: 'Bearer oauth-test', 'anthropic-beta': 'safeguards-test, another-beta' }
let api: ApiServer

beforeEach(async () => {
  upstream.mockReset()
  answer.mockClear()
  api = new ApiServer({ key: () => 'adp-test-key', answer, models: async () => [] })
  await api.start(0)
})

afterEach(async () => api.stop())

function post(path: string, body: string, headers: Record<string, string> = native): Promise<Response> {
  return fetch(`http://127.0.0.1:${api.port}/v1/${path}`, { method: 'POST', body, headers })
}

function reply(statusCode: number, headers: Record<string, string>): PassThrough {
  const response = Object.assign(new PassThrough(), { statusCode, headers })
  upstream.mockImplementation((_options: RequestOptions, receive: (res: typeof response) => void) => Object.assign(new EventEmitter(), {
    setTimeout: vi.fn(),
    end: vi.fn(() => receive(response))
  }))
  return response
}

describe('native Anthropic Messages', () => {
  it.each(['bearer', 'x-api-key'])('serves IDE discovery and classifier checks with local %s authentication', async (scheme) => {
    await api.stop()
    api = new ApiServer({ key: () => 'local', anthropicApiKey: 'provider', answer, models: async () => [] })
    await api.start(0)
    const headers: Record<string, string> = { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'checks' }
    headers[scheme === 'bearer' ? 'authorization' : 'x-api-key'] = scheme === 'bearer' ? 'Bearer local' : 'local'
    const list = '{"data":[{"id":"claude-sonnet-4-6"}]}'
    reply(200, { 'content-type': 'application/json' }).end(list)
    expect(await (await fetch(`http://127.0.0.1:${api.port}/v1/models`, { headers })).text()).toBe(list)
    expect(upstream.mock.calls[0][0]).toMatchObject({ method: 'GET', path: '/v1/models' })
    const result = '{"safeguard_results":[]}'
    reply(200, { 'content-type': 'application/json' }).end(result)
    expect(await (await post('messages', '{"model":"claude-sonnet-4-6","safeguards":{}}', headers)).text()).toBe(result)
    expect(upstream.mock.calls[1][0].headers).toMatchObject({ 'x-api-key': 'provider', 'anthropic-beta': 'checks' })
    expect(upstream.mock.calls[1][0].headers).not.toHaveProperty('authorization')
    expect(answer).not.toHaveBeenCalled()
  })

  it('streams Anthropic’s verdicts and tool IDs without rewriting the request or reply', async () => {
    api.log.enabled = true
    const response = reply(200, { 'content-type': 'text/event-stream', 'request-id': 'req_test' })
    const body = '{ "model": "claude-sonnet-4-6", "stream": true, "safeguards": {"example":true}, "future_field": "і" }'
    const event = 'event: content_block_start\ndata: {"content_block":{"type":"tool_use","id":"toolu_provider"}}\n\n'
    const verdict = 'event: message_delta\ndata: {"delta":{"safeguard_results":[{"tool_use_id":"toolu_provider"}]}}\n\n'
    response.write(event)
    const res = await post('messages?beta=true', body, { ...native, 'anthropic-version': '2023-06-01', 'anthropic-test': 'as-sent' })
    expect(res.headers.get('request-id')).toBe('req_test')
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
    expect(await reader.read()).toEqual({ value: event, done: false })
    response.end(verdict)
    expect(await reader.read()).toEqual({ value: verdict, done: false })
    expect((await reader.read()).done).toBe(true)
    expect(upstream.mock.calls[0][0]).toMatchObject({ hostname: 'api.anthropic.com', method: 'POST', path: '/v1/messages?beta=true' })
    const headers = upstream.mock.calls[0][0].headers
    expect(headers).toMatchObject({ authorization: 'Bearer oauth-test', 'anthropic-beta': native['anthropic-beta'], 'anthropic-version': '2023-06-01', 'anthropic-test': 'as-sent' })
    expect(headers).not.toHaveProperty('x-api-key')
    expect(headers).not.toHaveProperty('x-adp-api-key')
    expect(upstream.mock.results[0].value.end).toHaveBeenCalledWith(Buffer.from(body))
    expect(answer).not.toHaveBeenCalled()
    expect(api.log.list()[0]).toMatchObject({ ranModel: 'claude-sonnet-4-6', via: 'direct', stream: true })
    expect(JSON.stringify(api.log.list())).not.toMatch(/oauth-test|adp-test-key/)
  })

  it('logs streamed usage after the preview limit, preserving split events and cumulative counts', async () => {
    api.log.enabled = true
    const response = reply(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    response.write('data: {"type":"message_start","message":{"model":"claude-resolved","usage":{"input_tokens":21,"output_tokens":1}}}\r\n\r\n')
    response.write('data: ' + 'x'.repeat(270_000) + '\n\n')
    response.write('data: {"type":"content_block_start","content_block":{"type":"tool_use","name":"Read"}}\n\n')
    const res = await post('messages', '{"model":"claude-test","stream":true,"tools":[{"name":"Read"}]}')
    response.write('data: {"type":"message_delta","usage":{"output_')
    response.end('tokens":14},"delta":{"stop_reason":"tool_use"}}\n\n')
    await res.text()
    expect(api.log.list()[0]).toMatchObject({ subscription: 'claude', via: 'direct', ranModel: 'claude-resolved',
      inputTokens: 21, outputTokens: 14, finish: 'tool_use', tools: 1, toolCalls: ['Read'] })
  })

  it('logs usage from JSON messages and input-only token counts', async () => {
    api.log.enabled = true
    const body = '{"model":"claude-test","messages":[]}'
    reply(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      model: 'claude-resolved', content: [{ type: 'tool_use', name: 'Read' }], stop_reason: 'tool_use',
      usage: { input_tokens: 0, output_tokens: 12 }
    }))
    await (await post('messages', body)).text()
    expect(api.log.list()[0]).toMatchObject({ ranModel: 'claude-resolved', inputTokens: 0, outputTokens: 12,
      finish: 'tool_use', toolCalls: ['Read'] })
    reply(200, { 'content-type': 'application/json' }).end('{"input_tokens":7}')
    await (await post('messages/count_tokens', body)).text()
    expect(api.log.list()[0]).toMatchObject({ inputTokens: 7, outputTokens: null })
  })

  it('relays provider errors for native token counts without estimating or using the CLI', async () => {
    const body = '{"type":"error","error":{"type":"rate_limit_error","message":"Provider limit"}}'
    reply(429, { 'content-type': 'application/json', 'retry-after': '2', 'x-should-retry': 'true', 'anthropic-ratelimit-requests-remaining': '0' }).end(body)
    const res = await post('messages/count_tokens?beta=true', '{"model":"claude-sonnet-4-6","messages":[]}', {
      ...native, authorization: '', 'x-api-key': 'sk-ant-test'
    })
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('2')
    expect(res.headers.get('x-should-retry')).toBe('true')
    expect(res.headers.get('anthropic-ratelimit-requests-remaining')).toBe('0')
    expect(await res.text()).toBe(body)
    expect(upstream.mock.calls[0][0].path).toBe('/v1/messages/count_tokens?beta=true')
    expect(upstream.mock.calls[0][0].headers).toMatchObject({ 'x-api-key': 'sk-ant-test' })
    expect(upstream.mock.calls[0][0].headers).not.toHaveProperty('authorization')
    expect(answer).not.toHaveBeenCalled()
  })

  it('requires the local key and a native model, and keeps subscription requests on the CLI', async () => {
    const body = '{"model":"claude-sonnet-4-6","messages":[{"role":"user","content":"hi"}]}'
    expect((await post('messages', body, { ...native, 'x-adp-api-key': '' })).status).toBe(401)
    expect((await post('messages', body.replace('claude-sonnet-4-6', 'claude/sonnet'))).status).toBe(400)
    expect((await post('messages', body, { ...native, authorization: '' })).status).toBe(401)
    expect((await post('messages', body, { ...native, ...auth })).status).toBe(401)
    expect(upstream).not.toHaveBeenCalled()
    upstream.mockImplementation(() => {
      const outgoing = new EventEmitter()
      return Object.assign(outgoing, { setTimeout: vi.fn(), end: () => outgoing.emit('error', new Error('Connection refused')) })
    })
    const res = await post('messages', body)
    expect(res.status).toBe(502)
    expect(await res.json()).toMatchObject({ type: 'error', error: { type: 'api_error' } })
    expect(answer).not.toHaveBeenCalled()
    expect((await post('messages', body, auth)).status).toBe(200)
    expect(answer).toHaveBeenCalledTimes(1)
  })
})
