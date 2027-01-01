/** Where the built-in proxy sends a request. The same rules as resources/mitmproxy/cdp_addon.py. */

export const ANTHROPIC_HOST = 'api.anthropic.com'
export const OPENAI_HOST = 'api.openai.com'
export const CHATGPT_HOST = 'chatgpt.com'
const CODEX_PREFIX = '/backend-api/codex'

export type Listener = 'claude' | 'codex'

export interface Target {
  tls: boolean
  host: string
  port: number
  path: string
  /** What the Host header must say; null keeps the client's. */
  hostHeader: string | null
}

/** chatgpt.com path for a Codex request made against our /v1 base URL, or null. */
export function chatgptPath(path: string): string | null {
  return path === '/v1' || path.startsWith('/v1/') || path.startsWith('/v1?') ? CODEX_PREFIX + path.slice(3) : null
}

/** The compressor's address, or null when its URL cannot be used. */
export function compressorTarget(url: string, listener: Listener, path: string): Target | null {
  let u: URL
  try { u = new URL(url) } catch { return null }
  if (!['http:', 'https:'].includes(u.protocol) || !u.hostname) return null
  const tls = u.protocol === 'https:'
  return {
    tls, host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) || (tls ? 443 : 80), path,
    // headroom sees the host the client meant; Codex's names our own port.
    hostHeader: listener === 'codex' ? OPENAI_HOST : null
  }
}

/**
 * Straight to the provider. Codex with a ChatGPT login (a ChatGPT-Account-Id header) goes where it would go without
 * our base URL.
 */
export function providerTarget(listener: Listener, path: string, chatgpt: boolean): Target {
  const to = (host: string, p = path): Target => ({ tls: true, host, port: 443, path: p, hostHeader: listener === 'codex' ? host : null })
  if (listener === 'claude') return to(ANTHROPIC_HOST)
  const codexPath = chatgpt ? chatgptPath(path) : null
  return codexPath ? to(CHATGPT_HOST, codexPath) : to(OPENAI_HOST)
}
