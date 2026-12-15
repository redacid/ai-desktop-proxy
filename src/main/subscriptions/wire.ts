import type { ServerResponse } from 'node:http'
import type { Answer, ChatImage } from './cli'

/**
 * How one API format writes its answer: text as it streams, the end (text, function calls, usage), or an error.
 * Each format of the API (chat completions, Anthropic messages, OpenAI responses) has one; the server runs the
 * tool the same way for all of them.
 */
export interface Writer {
  /** A piece of text while the tool writes (only streams use it). */
  delta(text: string): void
  done(answer: Answer): void
  /** Before anything was sent the error is the HTTP answer; inside a stream it is the stream's last event. */
  fail(status: number, type: string, code: string | null, message: string): void
}

export function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

export function startStream(res: ServerResponse): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
}

/** One server-sent event with a name, as the Anthropic and Responses streams send them. */
export const event = (name: string, data: object): string => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`

/** Text of content parts in the shapes the formats use ({type: "text" | "input_text" | "output_text", text}). */
export function partsText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return (content as { type?: string; text?: unknown }[])
    .map((p) => typeof p?.text === 'string' ? p.text : p?.type?.includes('image') ? '[image not passed on]' : '')
    .filter(Boolean).join('\n')
}

export type Part = { type?: string; text?: string; image_url?: { url?: unknown } | string }

/** Image types both Claude Code and Codex take. */
export const DATA_URL = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/

/** Function names as OpenAI takes them; also valid MCP tool names. */
export const FUNCTION_NAME = /^[A-Za-z0-9_-]{1,64}$/

/** An image part's data URL as a media type and base64 data, or why it cannot be used. */
export function readImage(part: Part): ChatImage | string {
  const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url
  if (typeof url !== 'string') return 'an image_url part needs image_url.url'
  const m = DATA_URL.exec(url)
  if (m) return { mediaType: m[1], data: m[2].replace(/\s+/g, '') }
  if (/^https?:/i.test(url)) return 'images must be sent as data: URLs (base64); the API does not download images from the web'
  return 'images must be PNG, JPEG, GIF or WebP data: URLs (data:image/png;base64,…)'
}
