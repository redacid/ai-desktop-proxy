import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import type { ClientTool } from './bridge'
import type { ChatImage, ChatTurn } from './cli'
import { event, FUNCTION_NAME, partsText, sendJson, startStream, type Writer } from './wire'

/**
 * The Anthropic Messages format (POST /v1/messages), for Claude Code and the agents built on it (the Claude
 * Agent of JetBrains IDEs and Zed talk to a "gateway" this way). The conversation, its tools and the answer
 * are mapped onto the same tool run as chat completions: `tool_use` blocks are the function calls,
 * `tool_result` blocks their results.
 */

type Block = {
  type?: string
  text?: unknown
  source?: { type?: string; media_type?: unknown; data?: unknown }
  id?: unknown
  name?: unknown
  input?: unknown
  tool_use_id?: unknown
  content?: unknown
  is_error?: unknown
}

const MEDIA = /^image\/(png|jpeg|gif|webp)$/

function readImage(block: Block): ChatImage | string {
  const { source } = block
  if (source?.type !== 'base64' || typeof source.media_type !== 'string' || typeof source.data !== 'string') {
    return 'images must be sent as base64 (source.type "base64"); the API does not download images'
  }
  if (!MEDIA.test(source.media_type)) return 'images must be PNG, JPEG, GIF or WebP'
  return { mediaType: source.media_type, data: source.data.replace(/\s+/g, '') }
}

/** The text of a tool result's content; a failed one says so, since the model sees only text. */
function resultText(block: Block): string {
  const text = partsText(block.content)
  return block.is_error === true ? `Error: ${text}` : text
}

/** The conversation and functions of a Messages request, or why it cannot be answered. */
export function readAnthropic(body: Record<string, unknown>): { messages: ChatTurn[]; tools: ClientTool[] } | string {
  if (!Array.isArray(body.messages) || !body.messages.length) return 'messages must be a non-empty array'
  const turns: ChatTurn[] = []
  const system = partsText(body.system)
  if (system) turns.push({ role: 'system', content: system })
  let images = 0
  for (const m of body.messages as { role?: unknown; content?: unknown }[]) {
    const role = m?.role
    // Newer Claude Code also sends instructions as `system` messages between the turns.
    if (role === 'system') {
      const text = partsText(m.content)
      if (text) turns.push({ role: 'system', content: text })
      continue
    }
    if (role !== 'user' && role !== 'assistant') return `unknown role ${String(role)}`
    const blocks: Block[] = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content as Block[] : []
    let content = ''
    const turnImages: ChatImage[] = []
    const calls: NonNullable<ChatTurn['toolCalls']> = []
    const results: ChatTurn[] = []
    for (const b of blocks) {
      if (b?.type === 'text' && typeof b.text === 'string') content += (content ? '\n' : '') + b.text
      else if (b?.type === 'image') {
        const image = readImage(b)
        if (typeof image === 'string') return image
        turnImages.push(image)
        content += `[image ${++images}]`
      } else if (b?.type === 'tool_use') {
        calls.push({ id: String(b.id ?? ''), name: String(b.name ?? ''), arguments: JSON.stringify(b.input ?? {}) })
      } else if (b?.type === 'tool_result') {
        results.push({ role: 'tool', toolCallId: String(b.tool_use_id ?? ''), content: resultText(b) })
      }
      // thinking, redacted_thinking, documents and server tool blocks carry nothing the tool can use.
    }
    if (results.length) {
      // Results go last, so a waiting session finds them; text sent beside them (reminders) rides on the last one.
      if (content) results[results.length - 1].content += `\n\n${content}`
      turns.push(...results)
      continue
    }
    turns.push({ role, content, ...(turnImages.length ? { images: turnImages } : {}), ...(calls.length ? { toolCalls: calls } : {}) })
  }
  if (!turns.some((t) => t.role === 'user' && t.content)) return 'messages need at least one user message with text'
  const tools = readTools(body)
  return typeof tools === 'string' ? tools : { messages: turns, tools }
}

/** Client tools ({name, description, input_schema}); the provider's own server tools (typed, e.g. web search) are left out. */
function readTools(body: Record<string, unknown>): ClientTool[] | string {
  const choice = body.tool_choice as { type?: string } | undefined
  if (!Array.isArray(body.tools) || choice?.type === 'none') return []
  const tools: ClientTool[] = []
  for (const t of body.tools as { type?: unknown; name?: unknown; description?: unknown; input_schema?: unknown }[]) {
    if (t?.type !== undefined && t.type !== 'custom') continue
    if (typeof t.name !== 'string' || !FUNCTION_NAME.test(t.name)) return `invalid tool name ${JSON.stringify(t?.name)}`
    if (tools.some((x) => x.name === t.name)) continue
    const schema = t.input_schema && typeof t.input_schema === 'object' && !Array.isArray(t.input_schema) ? t.input_schema as Record<string, unknown> : {}
    tools.push({ name: t.name, description: typeof t.description === 'string' ? t.description : '', parameters: { type: 'object', properties: {}, ...schema } })
  }
  return tools
}

/** A rough count for /v1/messages/count_tokens (about four characters a token); the tools do not report one. */
export function countTokens(body: { system?: unknown; messages?: unknown; tools?: unknown }): number {
  return Math.ceil(JSON.stringify([body.system ?? '', body.messages ?? [], body.tools ?? []]).length / 4)
}

const STOP: Record<string, string> = { stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use' }
/** Anthropic names the error types a little differently. */
const ERROR_TYPE: Record<string, string> = { server_error: 'api_error' }

/** Writes the Messages answer: one JSON message, or the event stream Claude Code reads. */
export function anthropicWriter(res: ServerResponse, stream: boolean, model: string): Writer {
  const id = `msg_${randomUUID().replace(/-/g, '')}`
  let started = false
  let textOpen = false
  let index = 0
  const start = (): void => {
    if (started) return
    started = true
    startStream(res)
    res.write(event('message_start', {
      type: 'message_start',
      message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } }
    }))
  }
  const text = (t: string): void => {
    start()
    if (!textOpen) {
      textOpen = true
      res.write(event('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }))
    }
    res.write(event('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: t } }))
  }
  const close = (): void => {
    res.write(event('content_block_stop', { type: 'content_block_stop', index }))
    index++
  }
  let streamed = false
  return {
    delta(t) {
      if (!stream || !t) return
      streamed = true
      text(t)
    },
    done(answer) {
      const calls = (answer.toolCalls ?? []).map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: parseArguments(c.arguments) }))
      const stopReason = STOP[answer.finish] ?? 'end_turn'
      const usage = { input_tokens: answer.usage.inputTokens, output_tokens: answer.usage.outputTokens }
      if (!stream) {
        const content = [...(answer.text ? [{ type: 'text', text: answer.text }] : []), ...calls]
        return sendJson(res, 200, { id, type: 'message', role: 'assistant', model, content, stop_reason: stopReason, stop_sequence: null, usage })
      }
      start()
      if (!streamed && answer.text) text(answer.text)
      if (textOpen) close()
      for (const c of calls) {
        res.write(event('content_block_start', { type: 'content_block_start', index, content_block: { ...c, input: {} } }))
        res.write(event('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(c.input) } }))
        close()
      }
      res.write(event('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage }))
      res.end(event('message_stop', { type: 'message_stop' }))
    },
    fail(status, type, _code, message) {
      const error = { type: 'error', error: { type: ERROR_TYPE[type] ?? type, message } }
      if (!started) sendJson(res, status, error)
      else res.end(event('error', error))
    }
  }
}

/** Arguments the tool gave as JSON text, as the object Anthropic's `input` is. */
function parseArguments(args: string): unknown {
  try {
    const value = JSON.parse(args) as unknown
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}
