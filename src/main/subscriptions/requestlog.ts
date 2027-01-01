import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { ApiRequestEntry } from '@shared/ipc'

/**
 * A request log, shown on the Requests tab while it is turned on: the latest requests, what they asked for,
 * which subscription and model answered (through the proxy or direct), and what went back. The API has one, and the
 * built-in proxy another for the agents' own requests (proxy/tap.ts). Memory only, never
 * written to disk; turning it off drops it. No headers but the client's User-Agent are kept, so never the key.
 */

/** At most this many requests, none older than MAX_AGE_MS. */
export const MAX_ENTRIES = 100
export const MAX_AGE_MS = 10 * 60_000
/** Request and response bodies are cut to this many characters each (an agent's request is often over 64 KiB). */
export const MAX_BODY_CHARS = 256 * 1024

const current = new AsyncLocalStorage<ApiRequestEntry>()

/** Records where the request now being answered went; a no-op outside a logged request. */
export function noteRoute(model: string, via: 'proxy' | 'direct' | 'local'): void {
  const entry = current.getStore()
  if (entry) Object.assign(entry, { ranModel: model, via })
}

/** Appends to a body kept in the log, cut at MAX_BODY_CHARS. */
export function clip(kept: string, more: string): string {
  return kept.length >= MAX_BODY_CHARS ? kept : (kept + more).slice(0, MAX_BODY_CHARS)
}

/** A name or id from a body, cut so that an entry stays small. */
export const label = (v: unknown): string | null => (typeof v === 'string' && v ? v.slice(0, 200) : null)

/** Notes a function the answer called; a list beyond any real answer is cut. */
export function noteCall(entry: ApiRequestEntry, name: string): void {
  if (entry.toolCalls.length < 200) entry.toolCalls.push(name.slice(0, 200))
}

export class RequestLog {
  private on = false
  private entries: ApiRequestEntry[] = []

  constructor(private readonly now: () => number = Date.now) {}

  get enabled(): boolean {
    return this.on
  }

  set enabled(on: boolean) {
    this.on = on
    if (!on) this.entries = []
  }

  /** A new entry for a request (null while the log is off); later fields are filled in as the request goes. */
  begin(method: string, path: string, client: string | null, source: ApiRequestEntry['source'] = 'api'): ApiRequestEntry | null {
    if (!this.on) return null
    const entry: ApiRequestEntry = {
      id: randomUUID(), source, at: new Date(this.now()).toISOString(), method, path, client,
      model: null, subscription: null, ranModel: null, via: null, stream: false, tools: 0, resumed: false,
      status: null, ms: null, finish: null, toolCalls: [], answerId: null, continues: null, inputTokens: null, outputTokens: null,
      request: '', requestChars: 0, response: '', responseChars: 0
    }
    this.entries.push(entry)
    this.prune()
    return entry
  }

  /** Runs `fn` with `entry` as the request noteRoute fills in. */
  run<T>(entry: ApiRequestEntry | null, fn: () => T): T {
    return entry ? current.run(entry, fn) : fn()
  }

  /** Newest first; copies, so the caller cannot change the log. */
  list(): ApiRequestEntry[] {
    this.prune()
    return this.entries.map((e) => ({ ...e, toolCalls: [...e.toolCalls] })).reverse()
  }

  private prune(): void {
    const oldest = this.now() - MAX_AGE_MS
    this.entries = this.entries.filter((e) => Date.parse(e.at) >= oldest).slice(-MAX_ENTRIES)
  }
}
