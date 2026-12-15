import { afterEach, describe, expect, it } from 'vitest'
import { countTokens, readAnthropic } from './anthropic'
import type { Answer } from './cli'
import { readResponses } from './responses'
import { ApiServer, type AnswerFn } from './server'

const KEY = 'adp-test-key'
let server: ApiServer | null = null

afterEach(async () => {
  await server?.stop()
  server = null
})

async function start(answer: AnswerFn): Promise<string> {
  server = new ApiServer({ key: () => KEY, answer, models: async () => [{ id: 'claude', owner: 'claude' }] })
  await server.start(0)
  return `http://127.0.0.1:${server.port}/v1`
}

const done = (text: string): Answer => ({ text, usage: { inputTokens: 3, outputTokens: 2 }, finish: 'stop' })

async function rpc(url: string, method: string, params: object = {}): Promise<Record<string, unknown>> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  const text = await res.text()
  const json = text.startsWith('event:') ? text.split('\n').find((l) => l.startsWith('data: '))!.slice(6) : text
  return (JSON.parse(json) as { result: Record<string, unknown> }).result
}

/** A tool that calls the caller's first function with `args` and answers with its result. */
const agent = (args: object): AnswerFn => async (_id, _model, _messages, onDelta, _signal, mcpUrl) => {
  if (!mcpUrl) return done('no functions')
  const { tools } = await rpc(mcpUrl, 'tools/list') as { tools: { name: string }[] }
  onDelta('Let me check. ')
  const result = await rpc(mcpUrl, 'tools/call', { name: tools[0].name, arguments: args }) as { content: { text: string }[] }
  return done(`Result: ${result.content[0].text}`)
}

/** The data of each server-sent event, by event name. */
const events = (text: string): { name: string; data: Record<string, unknown> }[] => text.split('\n\n').filter(Boolean).map((e) => {
  const name = /^event: (.+)$/m.exec(e)?.[1] ?? ''
  return { name, data: JSON.parse(/^data: (.+)$/m.exec(e)![1]) as Record<string, unknown> }
})

describe('Anthropic messages', () => {
  it('reads system, images, tool calls and results; results come last with the text beside them', () => {
    const read = readAnthropic({
      system: [{ type: 'text', text: 'Be brief.' }],
      tools: [{ name: 'Bash', description: 'Run', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }, { type: 'web_search_20250305', name: 'web_search' }],
      messages: [
        { role: 'system', content: 'Use tools.' },
        { role: 'user', content: [{ type: 'text', text: 'List files' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBO' } }] },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm' }, { type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'ls' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'a.txt' }] }, { type: 'text', text: '<reminder>' }] }
      ]
    })
    if (typeof read === 'string') throw new Error(read)
    expect(read.tools.map((t) => t.name)).toEqual(['Bash'])
    expect(read.messages).toEqual([
      { role: 'system', content: 'Be brief.' },
      { role: 'system', content: 'Use tools.' },
      { role: 'user', content: 'List files[image 1]', images: [{ mediaType: 'image/png', data: 'iVBO' }] },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'Bash', arguments: '{"command":"ls"}' }] },
      { role: 'tool', toolCallId: 'call_1', content: 'a.txt\n\n<reminder>' }
    ])
    expect(readAnthropic({ messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'http://x' } }] }] })).toContain('base64')
    expect(countTokens({ messages: [{ role: 'user', content: 'x'.repeat(400) }] })).toBeGreaterThan(100)
  })

  it('streams text and a tool_use block, then carries on with the tool_result', async () => {
    const url = await start(agent({ command: 'ls' }))
    const bash = { name: 'Bash', description: 'Run a command', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }
    const ask = { role: 'user', content: 'List files' }
    const headers = { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }
    const res = await fetch(`${url}/messages?beta=true`, { method: 'POST', headers, body: JSON.stringify({ model: 'claude-sonnet-4-6', stream: true, max_tokens: 100, tools: [bash], messages: [ask] }) })
    const first = events(await res.text())
    expect(first.map((e) => e.name)).toEqual(['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop',
      'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop'])
    const use = first[4].data.content_block as { type: string; id: string; name: string }
    expect(use).toMatchObject({ type: 'tool_use', name: 'Bash' })
    expect(first[5].data.delta).toEqual({ type: 'input_json_delta', partial_json: '{"command":"ls"}' })
    expect(first[7].data.delta).toMatchObject({ stop_reason: 'tool_use' })

    const second = await (await fetch(`${url}/messages`, { method: 'POST', headers, body: JSON.stringify({
      model: 'claude-sonnet-4-6', max_tokens: 100, tools: [bash],
      messages: [ask, { role: 'assistant', content: [{ type: 'tool_use', id: use.id, name: 'Bash', input: { command: 'ls' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, content: 'a.txt' }] }]
    }) })).json() as { content: { type: string; text: string }[]; stop_reason: string }
    expect(second).toMatchObject({ content: [{ type: 'text', text: 'Result: a.txt' }], stop_reason: 'end_turn' })
    expect(server!.bridge.size).toBe(0)
  })

  it('lists the models in the Anthropic Models API shape for an Anthropic client', async () => {
    const url = await start(async () => done(''))
    const res = await fetch(`${url}/models`, { headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01' } })
    expect(res.status).toBe(200)
    const list = await res.json() as { data: { type: string; id: string }[]; has_more: boolean; first_id: string; last_id: string }
    expect(list.has_more).toBe(false)
    expect(list.data.length).toBeGreaterThan(0)
    expect(list.data.every((m) => m.type === 'model')).toBe(true)
    expect(list.first_id).toBe(list.data[0].id)
    expect(list.last_id).toBe(list.data.at(-1)!.id)
  })
})

describe('OpenAI responses', () => {
  it('reads instructions, messages, function and custom calls with their outputs', () => {
    const read = readResponses({
      instructions: 'You are Codex.',
      tools: [{ type: 'function', name: 'shell', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
        { type: 'custom', name: 'apply_patch', description: 'Patch files', format: { type: 'grammar', definition: 'start: "*** Begin Patch"' } },
        { type: 'web_search' }],
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix it' }] },
        { type: 'reasoning', summary: [] },
        { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"cmd":"ls"}' },
        { type: 'custom_tool_call', call_id: 'c2', name: 'apply_patch', input: '*** Begin Patch' },
        { type: 'function_call_output', call_id: 'c1', output: 'a.txt' },
        { type: 'custom_tool_call_output', call_id: 'c2', output: [{ type: 'input_text', text: 'Done' }] }
      ]
    })
    if (typeof read === 'string') throw new Error(read)
    expect(read.tools.map((t) => t.name)).toEqual(['shell', 'apply_patch'])
    expect(read.tools[1].description).toContain('*** Begin Patch')
    expect(read.routes.get('apply_patch')).toEqual({ name: 'apply_patch', namespace: null, custom: true })
    expect(read.messages).toEqual([
      { role: 'system', content: 'You are Codex.' },
      { role: 'user', content: 'Fix it' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'shell', arguments: '{"cmd":"ls"}' }, { id: 'c2', name: 'apply_patch', arguments: '{"input":"*** Begin Patch"}' }] },
      { role: 'tool', toolCallId: 'c1', content: 'a.txt' },
      { role: 'tool', toolCallId: 'c2', content: 'Done' }
    ])
    expect(readResponses({ input: 'hi' })).toMatchObject({ messages: [{ role: 'user', content: 'hi' }] })
  })

  it('streams a custom tool call, then carries on with its output', async () => {
    const url = await start(agent({ input: '*** Begin Patch\n*** End Patch' }))
    const patch = { type: 'custom', name: 'apply_patch', description: 'Patch files', format: { type: 'grammar', syntax: 'lark', definition: 'start: x' } }
    const ask = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix it' }] }
    const post = (body: object): Promise<Response> => fetch(`${url}/responses`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const first = events(await (await post({ model: 'codex/gpt-5.5', stream: true, store: false, tools: [patch], input: [ask] })).text())
    const types = first.map((e) => e.data.type)
    expect(types[0]).toBe('response.created')
    expect(types).toContain('response.output_text.delta')
    expect(types).toContain('response.custom_tool_call_input.done')
    expect(types.at(-1)).toBe('response.completed')
    expect(first.every((e) => e.name === e.data.type)).toBe(true)
    const call = first.filter((e) => e.data.type === 'response.output_item.done').map((e) => e.data.item as Record<string, string>).find((i) => i.type === 'custom_tool_call')!
    expect(call).toMatchObject({ name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' })
    const completed = first.at(-1)!.data.response as { usage: { total_tokens: number }; output: { type: string }[] }
    expect(completed.output.map((o) => o.type)).toEqual(['message', 'custom_tool_call'])

    const second = await (await post({ model: 'codex/gpt-5.5', tools: [patch], input: [ask,
      { type: 'custom_tool_call', call_id: call.call_id, name: 'apply_patch', input: call.input },
      { type: 'custom_tool_call_output', call_id: call.call_id, output: 'Success' }] })).json() as { status: string; output: { type: string; content: { text: string }[] }[] }
    expect(second.status).toBe('completed')
    expect(second.output[0].content[0].text).toBe('Result: Success')
    expect(server!.bridge.size).toBe(0)
  })

  it('offers namespaced tools of an additional_tools item and calls them back with their namespace', async () => {
    const url = await start(agent({ duration_ms: 10 }))
    const additional = { type: 'additional_tools', role: 'developer', tools: [
      { type: 'namespace', name: 'clock', description: '', tools: [{ type: 'function', name: 'sleep', parameters: { type: 'object', properties: { duration_ms: { type: 'number' } } } }] },
      { type: 'namespace', name: 'functions', description: '', tools: [{ type: 'custom', name: 'exec', description: 'Run JavaScript' }] }] }
    const read = readResponses({ input: [additional, { role: 'user', content: 'hi' },
      { type: 'function_call', namespace: 'clock', name: 'sleep', call_id: 'c0', arguments: '{}' }] })
    if (typeof read === 'string') throw new Error(read)
    expect(read.tools.map((t) => t.name)).toEqual(['clock__sleep', 'exec'])
    expect(read.messages.at(-1)!.toolCalls![0].name).toBe('clock__sleep')
    const res = await (await fetch(`${url}/responses`, { method: 'POST', headers: { authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ model: 'gpt-6-luna', input: [additional, { role: 'user', content: 'Sleep' }] }) })).json() as { output: Record<string, unknown>[] }
    expect(res.output.at(-1)).toMatchObject({ type: 'function_call', name: 'sleep', namespace: 'clock', arguments: '{"duration_ms":10}' })
  })

  it('reports a failure inside the stream as response.failed', async () => {
    const url = await start(async (_id, _model, _messages, onDelta) => { onDelta('x'); throw new Error('boom') })
    const res = await fetch(`${url}/responses`, { method: 'POST', headers: { authorization: `Bearer ${KEY}` }, body: JSON.stringify({ model: 'codex', stream: true, input: 'hi' }) })
    const last = events(await res.text()).at(-1)!
    expect(last.data).toMatchObject({ type: 'response.failed', response: { status: 'failed', error: { message: 'boom' } } })
  })
})
