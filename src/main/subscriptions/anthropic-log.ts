import { StringDecoder } from 'node:string_decoder'
import type { ApiRequestEntry } from '@shared/ipc'
import { MAX_BODY_CHARS } from './requestlog'

interface Message {
  id?: unknown
  model?: unknown
  usage?: { input_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown; output_tokens?: unknown }
  stop_reason?: unknown
  content?: unknown
}

interface Event extends Message {
  input_tokens?: unknown
  type?: unknown
  message?: Message
  delta?: Message
  content_block?: { type?: unknown; name?: unknown }
}

/** One event, or a whole JSON answer, of the Messages API. */
export function recordAnthropic(entry: ApiRequestEntry, json: string): void {
  let event: Event
  try { event = JSON.parse(json) as Event } catch { return }
  if (!event || typeof event !== 'object') return
  const message = event.type === 'message_start' ? event.message : event
  if (!message) return
  if (typeof message.model === 'string') entry.ranModel = message.model
  if (typeof message.id === 'string') entry.answerId = message.id
  if (entry.path === '/v1/messages/count_tokens' && typeof event.input_tokens === 'number') entry.inputTokens = event.input_tokens
  const usage = message.usage
  if (typeof usage?.input_tokens === 'number') {
    // input_tokens leaves out what the cache served. A later event may repeat it without the cache's share.
    const cached = [usage.cache_read_input_tokens, usage.cache_creation_input_tokens].reduce<number>((n, v) => n + (typeof v === 'number' ? v : 0), 0)
    entry.inputTokens = Math.max(entry.inputTokens ?? 0, usage.input_tokens + cached)
  }
  if (typeof usage?.output_tokens === 'number') entry.outputTokens = usage.output_tokens
  const stop = event.delta?.stop_reason ?? message.stop_reason
  if (typeof stop === 'string') entry.finish = stop
  const blocks = Array.isArray(message.content) ? message.content : [event.content_block]
  for (const block of blocks) {
    if (block?.type === 'tool_use' && typeof block.name === 'string') entry.toolCalls.push(block.name)
  }
}

/** Observes provider bytes separately from the response preview. A large SSE event can be
 * skipped without losing the final usage event that follows it. */
export function logObserver(entry: ApiRequestEntry, mime: string, record = recordAnthropic, maxEvent = MAX_BODY_CHARS) {
  const stream = mime === 'text/event-stream'
  if (!stream && mime !== 'application/json') return
  const decoder = new StringDecoder('utf8')
  const limit = stream ? maxEvent : 32 * 1024 * 1024
  let pending = ''
  let oversized = false
  let data = ''
  let skipEvent = false
  function append(part: string): void {
    if (pending.length + part.length > limit) oversized = true
    if (!oversized) pending += part
  }
  function line(): void {
    const text = pending.replace(/\r$/, '')
    if (oversized) skipEvent = true
    else if (!text) {
      if (data && !skipEvent) record(entry, data)
      data = ''
      skipEvent = false
    } else if (!skipEvent && text.startsWith('data:')) {
      if (data.length + text.length > limit) skipEvent = true
      else data += text.slice(5) + '\n'
    }
    pending = ''
    oversized = false
  }
  return {
    write(chunk: Buffer) {
      const text = decoder.write(chunk)
      if (!stream) return append(text)
      const lines = text.split('\n')
      for (let i = 0; i < lines.length - 1; i++) {
        append(lines[i])
        line()
      }
      append(lines[lines.length - 1])
    },
    end() {
      append(decoder.end())
      if (!stream && !oversized) record(entry, pending)
    }
  }
}
