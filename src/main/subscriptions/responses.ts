import { randomBytes } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import type { ClientTool, ToolCall } from './bridge'
import type { ChatImage, ChatTurn } from './cli'
import { event, FUNCTION_NAME, partsText, readImage, sendJson, startStream, type Writer } from './wire'

/**
 * The OpenAI Responses format (POST /v1/responses), which Codex speaks (also as the agent of JetBrains IDEs
 * and Zed with a custom "gateway"). Codex sends the whole conversation each time (`store: false`), so the
 * request maps onto the same tool run as chat completions: `function_call` items are the function calls,
 * `function_call_output` items their results. Codex's free-form tools (`custom`, such as apply_patch) go to the
 * model as functions with one string argument, `input`, and come back as `custom_tool_call` items.
 * Newer Codex models get their tools in an `additional_tools` input item, grouped in namespaces; a tool of a
 * namespace other than the default "functions" goes to the model as "<namespace>__<name>" and its call goes
 * back with `namespace`, without which Codex does not find it.
 */

/** Where a function the model sees came from: its own name, namespace and whether it is free-form. */
export interface Route { name: string; namespace: string | null; custom: boolean }

/** The namespace Codex calls without naming it. */
const DEFAULT_NAMESPACE = 'functions'

type Item = {
  type?: string
  namespace?: unknown
  tools?: unknown
  role?: unknown
  content?: unknown
  call_id?: unknown
  name?: unknown
  arguments?: unknown
  input?: unknown
  output?: unknown
}

/** A free-form tool's text as the function argument the model fills in. */
const CUSTOM_SCHEMA = {
  type: 'object',
  properties: {
    input: {
      type: 'string',
      description: 'The raw text the tool takes, exactly as its description says (for example JavaScript source for exec, '
        + 'a patch for apply_patch). Not JSON and not wrapped in an object.'
    }
  },
  required: ['input']
}
/** Room for a tool's grammar in its description. */
const MAX_GRAMMAR = 4000

const id = (prefix: string): string => `${prefix}_${randomBytes(16).toString('hex')}`

/** The conversation, the functions and which of them are free-form, or why the request cannot be answered. */
export function readResponses(body: Record<string, unknown>): { messages: ChatTurn[]; tools: ClientTool[]; routes: Map<string, Route> } | string {
  const turns: ChatTurn[] = []
  if (typeof body.instructions === 'string' && body.instructions) turns.push({ role: 'system', content: body.instructions })
  const items: Item[] = typeof body.input === 'string' ? [{ type: 'message', role: 'user', content: body.input }]
    : Array.isArray(body.input) ? body.input as Item[] : []
  if (!items.length) return 'input must be a string or a non-empty array'
  const tools = readTools([...(Array.isArray(body.tools) ? body.tools as ToolDef[] : []),
    ...items.flatMap((i) => i?.type === 'additional_tools' && Array.isArray(i.tools) ? i.tools as ToolDef[] : [])], body.tool_choice === 'none')
  if (typeof tools === 'string') return tools
  let images = 0
  // Calls of one step arrive as separate items; they belong to one assistant turn.
  const call = (c: ToolCall): void => {
    const last = turns[turns.length - 1]
    if (last?.role === 'assistant') last.toolCalls = [...(last.toolCalls ?? []), c]
    else turns.push({ role: 'assistant', content: '', toolCalls: [c] })
  }
  for (const item of items) {
    const type = item?.type ?? (item?.role ? 'message' : undefined)
    if (type === 'message') {
      const role = item.role
      if (role !== 'system' && role !== 'developer' && role !== 'user' && role !== 'assistant') return `unknown role ${String(role)}`
      let content = ''
      const turnImages: ChatImage[] = []
      const parts = typeof item.content === 'string' ? [{ type: 'input_text', text: item.content }] : Array.isArray(item.content) ? item.content as { type?: string; text?: unknown; image_url?: unknown }[] : []
      for (const p of parts) {
        if (typeof p?.text === 'string') content += (content ? '\n' : '') + p.text
        else if (p?.type === 'input_image') {
          const image = readImage({ image_url: typeof p.image_url === 'string' ? p.image_url : undefined })
          if (typeof image === 'string') return image
          turnImages.push(image)
          content += `[image ${++images}]`
        }
      }
      turns.push({ role, content, ...(turnImages.length ? { images: turnImages } : {}) })
    } else if (type === 'function_call') {
      call({ id: String(item.call_id ?? ''), name: exposed(item), arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}) })
    } else if (type === 'custom_tool_call') {
      call({ id: String(item.call_id ?? ''), name: exposed(item), arguments: JSON.stringify({ input: String(item.input ?? '') }) })
    } else if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      turns.push({ role: 'tool', toolCallId: String(item.call_id ?? ''), content: partsText(item.output) })
    }
    // reasoning, web search and other provider-side items carry nothing the tool can use.
  }
  if (!turns.some((t) => t.role === 'user' && t.content)) return 'input needs at least one user message with text'
  return { messages: turns, ...tools }
}

/** The name the model knows a called tool by. */
const exposed = (item: Item): string => flat(String(item.name ?? ''), typeof item.namespace === 'string' ? item.namespace : null)
const flat = (name: string, namespace: string | null): string => namespace && namespace !== DEFAULT_NAMESPACE ? `${namespace}__${name}` : name

type ToolDef = { type?: unknown; name?: unknown; description?: unknown; parameters?: unknown; format?: { definition?: unknown }; tools?: unknown }

/** Function and free-form tools, also inside namespaces; the provider's own (web search, …) are left out. */
function readTools(defs: ToolDef[], none: boolean): { tools: ClientTool[]; routes: Map<string, Route> } | string {
  const routes = new Map<string, Route>()
  const tools: ClientTool[] = []
  if (none) return { tools, routes }
  const add = (t: ToolDef, namespace: string | null): string | null => {
    if (t?.type === 'namespace' && typeof t.name === 'string' && Array.isArray(t.tools)) {
      for (const child of t.tools as ToolDef[]) {
        const error = add(child, t.name)
        if (error) return error
      }
      return null
    }
    if (t?.type !== 'function' && t?.type !== 'custom') return null
    if (typeof t.name !== 'string') return `invalid tool name ${JSON.stringify(t?.name)}`
    const name = flat(t.name, namespace)
    if (!FUNCTION_NAME.test(name)) return namespace ? null : `invalid tool name ${JSON.stringify(t.name)}` // a namespaced name too long to offer
    if (routes.has(name)) return null
    const custom = t.type === 'custom'
    routes.set(name, { name: t.name, namespace: namespace && namespace !== DEFAULT_NAMESPACE ? namespace : null, custom })
    const description = typeof t.description === 'string' ? t.description : ''
    if (custom) {
      const grammar = typeof t.format?.definition === 'string' ? `\n\nThe input must follow this grammar:\n${t.format.definition.slice(0, MAX_GRAMMAR)}` : ''
      tools.push({ name, description: description + grammar, parameters: CUSTOM_SCHEMA })
    } else {
      const schema = t.parameters && typeof t.parameters === 'object' && !Array.isArray(t.parameters) ? t.parameters as Record<string, unknown> : {}
      tools.push({ name, description, parameters: { type: 'object', properties: {}, ...schema } })
    }
    return null
  }
  for (const t of defs) {
    const error = add(t, null)
    if (error) return error
  }
  return { tools, routes }
}

/** A call the model made, as the output item the caller expects for that tool. */
function callItem(c: ToolCall, routes: Map<string, Route>): Record<string, unknown> {
  const route = routes.get(c.name) ?? { name: c.name, namespace: null, custom: false }
  const where = { name: route.name, ...(route.namespace ? { namespace: route.namespace } : {}) }
  if (!route.custom) return { type: 'function_call', id: id('fc'), call_id: c.id, ...where, arguments: c.arguments, status: 'completed' }
  let input = c.arguments
  try {
    const args = JSON.parse(c.arguments) as { input?: unknown }
    if (typeof args.input === 'string') input = args.input
  } catch { /* the raw text then */ }
  return { type: 'custom_tool_call', id: id('ctc'), call_id: c.id, ...where, input, status: 'completed' }
}

/** Writes the Responses answer: one response object, or the event stream Codex reads. */
export function responsesWriter(res: ServerResponse, stream: boolean, model: string, routes: Map<string, Route>): Writer {
  const responseId = id('resp')
  const created = Math.floor(Date.now() / 1000)
  const response = (status: string, output: unknown[], extra: object = {}): object => ({
    id: responseId, object: 'response', created_at: created, status, model, output, error: null, incomplete_details: null,
    parallel_tool_calls: true, tool_choice: 'auto', tools: [], ...extra
  })
  let seq = 0
  const send = (type: string, data: object): void => { res.write(event(type, { type, sequence_number: seq++, ...data })) }
  let started = false
  const start = (): void => {
    if (started) return
    started = true
    startStream(res)
    send('response.created', { response: response('in_progress', []) })
    send('response.in_progress', { response: response('in_progress', []) })
  }
  const message = { id: id('msg'), open: false, text: '' }
  const text = (t: string): void => {
    start()
    if (!message.open) {
      message.open = true
      send('response.output_item.added', { output_index: 0, item: { id: message.id, type: 'message', status: 'in_progress', role: 'assistant', content: [] } })
      send('response.content_part.added', { item_id: message.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
    }
    message.text += t
    send('response.output_text.delta', { item_id: message.id, output_index: 0, content_index: 0, delta: t })
  }
  const messageItem = (t: string): object =>
    ({ id: message.id, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: t, annotations: [] }] })
  return {
    delta(t) {
      if (stream && t) text(t)
    },
    done(answer) {
      const calls = (answer.toolCalls ?? []).map((c) => callItem(c, routes))
      const usage = {
        input_tokens: answer.usage.inputTokens, input_tokens_details: { cached_tokens: 0 },
        output_tokens: answer.usage.outputTokens, output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: answer.usage.inputTokens + answer.usage.outputTokens
      }
      const finalText = message.text || answer.text
      const output = [...(finalText ? [messageItem(finalText)] : []), ...calls]
      const extra = answer.finish === 'length' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}
      const status = answer.finish === 'length' ? 'incomplete' : 'completed'
      if (!stream) return sendJson(res, 200, { ...response(status, output, extra), usage })
      start()
      if (!message.text && answer.text) text(answer.text)
      if (message.open) {
        send('response.output_text.done', { item_id: message.id, output_index: 0, content_index: 0, text: message.text })
        send('response.content_part.done', { item_id: message.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: message.text, annotations: [] } })
        send('response.output_item.done', { output_index: 0, item: messageItem(message.text) })
      }
      calls.forEach((item, i) => {
        const output_index = (message.open ? 1 : 0) + i
        const fn = item.type === 'function_call'
        send('response.output_item.added', { output_index, item: { ...item, status: 'in_progress', ...(fn ? { arguments: '' } : { input: '' }) } })
        if (fn) {
          send('response.function_call_arguments.delta', { item_id: item.id, output_index, delta: item.arguments })
          send('response.function_call_arguments.done', { item_id: item.id, output_index, arguments: item.arguments })
        } else {
          send('response.custom_tool_call_input.delta', { item_id: item.id, output_index, delta: item.input })
          send('response.custom_tool_call_input.done', { item_id: item.id, output_index, input: item.input })
        }
        send('response.output_item.done', { output_index, item })
      })
      send(status === 'completed' ? 'response.completed' : 'response.incomplete', { response: { ...response(status, output, extra), usage } })
      res.end()
    },
    fail(status, type, code, msg) {
      if (!started) return sendJson(res, status, { error: { message: msg, type, code } })
      send('response.failed', { response: response('failed', [], { error: { code: code ?? type, message: msg } }) })
      res.end()
    }
  }
}
