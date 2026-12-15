import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ToolBridge, callerFolder } from './bridge'
import { OWN_FOLDER_PREFIX, type Answer } from './cli'
import { ApiServer, type AnswerFn } from './server'

const KEY = 'adp-test-key'
let server: ApiServer | null = null

afterEach(async () => {
  await server?.stop()
  server = null
})

/** A tool's MCP client: one JSON-RPC request to the bridge, its result (read from JSON or a server-sent event). */
async function rpc(url: string, method: string, params: object = {}): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  })
  const text = await res.text()
  const json = text.startsWith('event:') ? text.split('\n').find((l) => l.startsWith('data: '))!.slice(6) : text
  return (JSON.parse(json) as { result: Record<string, unknown> }).result
}

const done = (text: string): Answer => ({ text, usage: { inputTokens: 3, outputTokens: 2 }, finish: 'stop' })

async function start(answer: AnswerFn): Promise<string> {
  server = new ApiServer({ key: () => KEY, answer, models: async () => [] })
  await server.start(0)
  return `http://127.0.0.1:${server.port}/v1/chat/completions`
}

const post = (url: string, body: object): Promise<Response> =>
  fetch(url, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })

const weather = { type: 'function', function: { name: 'get_weather', description: 'Weather in a city', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }
const ask = { role: 'user', content: 'Weather in Kyiv?' }

/** A tool that lists the functions, calls get_weather and answers with its result. */
const agent: AnswerFn = async (_id, _model, _messages, _onDelta, _signal, mcpUrl) => {
  if (!mcpUrl) return done('no functions')
  await rpc(mcpUrl, 'initialize', { protocolVersion: '2025-06-18' })
  const { tools } = await rpc(mcpUrl, 'tools/list') as { tools: { name: string; inputSchema: object }[] }
  const result = await rpc(mcpUrl, 'tools/call', { name: tools[0].name, arguments: { city: 'Kyiv' } }) as { content: { text: string }[] }
  return done(`Weather: ${result.content[0].text}`)
}

describe('function calling through the bridge', () => {
  it('returns the model\'s call to the caller and carries on with its result', async () => {
    const url = await start(agent)
    const first = await (await post(url, { model: 'codex', tools: [weather], messages: [ask] })).json() as {
      choices: { message: { content: string | null; tool_calls: { id: string; type: string; function: { name: string; arguments: string } }[] }; finish_reason: string }[]
    }
    expect(first.choices[0].finish_reason).toBe('tool_calls')
    const call = first.choices[0].message.tool_calls[0]
    expect(call).toMatchObject({ type: 'function', function: { name: 'get_weather', arguments: '{"city":"Kyiv"}' } })
    expect(server!.bridge.size).toBe(1)

    const second = await (await post(url, {
      model: 'codex', tools: [weather],
      messages: [ask, { role: 'assistant', content: null, tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: 'sunny' }]
    })).json() as { choices: { message: { content: string }; finish_reason: string }[] }
    expect(second.choices[0]).toMatchObject({ message: { content: 'Weather: sunny' }, finish_reason: 'stop' })
    expect(server!.bridge.size).toBe(0)
  })

  it('moves paths in the tool\'s own folder to the caller\'s working folder', async () => {
    const own = join(tmpdir(), `${OWN_FOLDER_PREFIX}Ab1-x9`)
    const url = await start(async (_id, _model, _messages, _onDelta, _signal, mcpUrl) => {
      await rpc(mcpUrl!, 'tools/call', { name: 'get_weather', arguments: { city: `${own}/notes/f.txt`, also: own } })
      return done('unreached')
    })
    const call = async (system: string): Promise<string> => {
      const r = await (await post(url, { model: 'claude', tools: [weather], messages: [{ role: 'system', content: system }, ask] })).json() as {
        choices: { message: { tool_calls: { function: { arguments: string } }[] } }[]
      }
      return r.choices[0].message.tool_calls[0].function.arguments
    }
    expect(JSON.parse(await call(' - Primary working directory: /home/me/proj\n'))).toEqual({ city: '/home/me/proj/notes/f.txt', also: '/home/me/proj' })
    expect(JSON.parse(await call('No folder here.'))).toEqual({ city: './notes/f.txt', also: '.' })
  })

  it('reads the caller\'s working folder as Claude Code and Codex state it', () => {
    expect(callerFolder([{ role: 'system', content: 'x\n - Primary working directory: /a/b\n' }])).toBe('/a/b')
    expect(callerFolder([{ role: 'user', content: '<environment_context>\n  <cwd>/c d/e</cwd>\n</environment_context>' }])).toBe('/c d/e')
    expect(callerFolder([{ role: 'user', content: 'hi' }])).toBeNull()
  })

  it('streams the call as a tool_calls chunk', async () => {
    const url = await start(agent)
    const text = await (await post(url, { model: 'claude', stream: true, tools: [weather], messages: [ask] })).text()
    const chunks = text.split('\n\n').filter((e) => e.startsWith('data: {')).map((e) => JSON.parse(e.slice(6)) as { choices: { delta: { tool_calls?: { function: { name: string } }[] }; finish_reason: string | null }[] })
    expect(chunks.some((c) => c.choices[0].delta.tool_calls?.[0].function.name === 'get_weather')).toBe(true)
    expect(chunks.at(-1)!.choices[0].finish_reason).toBe('tool_calls')
    expect(text.trim().endsWith('data: [DONE]')).toBe(true)
  })

  it('starts over from the written-out conversation when no session waits for the results', async () => {
    const seen: string[] = []
    const url = await start(async (_id, _model, messages) => {
      seen.push(...messages.map((m) => m.role))
      return done('ok')
    })
    const res = await post(url, {
      model: 'claude', tools: [weather],
      messages: [ask, { role: 'assistant', content: null, tool_calls: [{ id: 'call_old', type: 'function', function: { name: 'get_weather', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_old', content: 'rain' }]
    })
    expect(res.status).toBe(200)
    expect(seen).toEqual(['user', 'assistant', 'tool'])
  })

  it('refuses functions for Gemini and malformed tools', async () => {
    const url = await start(agent)
    expect((await post(url, { model: 'gemini', tools: [weather], messages: [ask] })).status).toBe(400)
    expect((await post(url, { model: 'claude', tools: [{ type: 'function', function: { name: 'bad name' } }], messages: [ask] })).status).toBe(400)
    // tool_choice "none" offers no functions: a plain answer.
    const plain = await (await post(url, { model: 'gemini', tools: [weather], tool_choice: 'none', messages: [ask] })).json() as { choices: { message: { content: string } }[] }
    expect(plain.choices[0].message.content).toBe('no functions')
  })

  it('refuses MCP requests for sessions that do not exist', async () => {
    await start(agent)
    expect((await fetch(`http://127.0.0.1:${server!.port}/mcp/nope`, { method: 'POST', body: '{}' })).status).toBe(404)
  })
})

describe('ToolBridge', () => {
  it('stops a session whose caller does not bring the results back', async () => {
    let signal: AbortSignal | null = null
    server = new ApiServer({
      key: () => KEY, models: async () => [], bridgeIdleMs: 100,
      answer: async (...args) => { signal = args[4]; return agent(...args) }
    })
    await server.start(0)
    const res = await post(`http://127.0.0.1:${server.port}/v1/chat/completions`, { model: 'codex', tools: [weather], messages: [ask] })
    expect(((await res.json()) as { choices: { finish_reason: string }[] }).choices[0].finish_reason).toBe('tool_calls')
    expect(server.bridge.size).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(server.bridge.size).toBe(0)
    expect(signal!.aborted).toBe(true)
  })

  it('stops every session on stopAll', async () => {
    const bridge = new ToolBridge(() => '')
    let signal: AbortSignal | null = null
    const step = bridge.start([{ name: 'f', description: '', parameters: { type: 'object' } }], (_url, _delta, s) => {
      signal = s
      return new Promise<Answer>(() => {})
    }, () => {}, new AbortController().signal)
    expect(bridge.size).toBe(1)
    bridge.stopAll()
    expect(signal!.aborted).toBe(true)
    expect(bridge.size).toBe(0)
    await expect(step).rejects.toThrow('stopped')
  })
})
