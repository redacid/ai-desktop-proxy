import type { ApiRequestEntry } from '@shared/ipc'
import { anthropicLogObserver } from './anthropic-log'
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import { request } from 'node:https'
import { pipeline } from 'node:stream/promises'

export const NATIVE_GATEWAY_KEY_HEADER = 'x-adp-api-key'
export type AnthropicAuth = { authorization: string } | { 'x-api-key': string }

const REQUEST_HEADERS = ['content-type', 'user-agent', 'accept']
const RESPONSE_HEADERS = ['content-type', 'content-length', 'content-encoding', 'cache-control', 'request-id', 'retry-after', 'x-should-retry']

/** Forward the native wire format, including beta fields and SSE events unknown to this app. */
export async function forwardAnthropic(req: IncomingMessage, res: ServerResponse, path: string, body: Buffer, auth: AnthropicAuth, entry?: ApiRequestEntry): Promise<number> {
  const url = req.url ?? ''
  const queryAt = url.indexOf('?')
  const query = queryAt < 0 ? '' : url.slice(queryAt)
  const headers: OutgoingHttpHeaders = {
    ...auth,
    'anthropic-version': '2023-06-01',
    'content-type': 'application/json',
    'content-length': body.length
  }
  for (const [name, value] of Object.entries(req.headers)) {
    if (REQUEST_HEADERS.includes(name) || name.startsWith('anthropic-')) headers[name] = value
  }

  const controller = new AbortController()
  const abort = (): void => { if (!res.writableFinished) controller.abort() }
  res.once('close', abort)
  try {
    if (res.destroyed) controller.abort()
    const upstream = await new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = request({ hostname: 'api.anthropic.com', path: path + query, method: req.method, headers, signal: controller.signal, agent: false }, resolve)
      outgoing.once('error', reject)
      outgoing.setTimeout(300_000, () => outgoing.destroy(new Error('Anthropic API timed out')))
      outgoing.end(body)
    })
    const responseHeaders: OutgoingHttpHeaders = {}
    for (const [name, value] of Object.entries(upstream.headers)) {
      if (RESPONSE_HEADERS.includes(name) || name.startsWith('anthropic-')) responseHeaders[name] = value
    }
    const status = upstream.statusCode ?? 502
    res.writeHead(status, responseHeaders)
    res.flushHeaders()
    if (entry && status === 200 && (!upstream.headers['content-encoding'] || upstream.headers['content-encoding'] === 'identity')) {
      const observer = anthropicLogObserver(entry, upstream.headers['content-type']?.split(';')[0].trim().toLowerCase() ?? '')
      if (observer) {
        upstream.on('data', (chunk: Buffer) => observer.write(chunk))
        upstream.once('end', () => observer.end())
      }
    }
    await pipeline(upstream, res)
    return status
  } finally {
    res.off('close', abort)
  }
}
