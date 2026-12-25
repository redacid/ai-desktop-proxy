import type { IncomingMessage, ServerResponse } from 'node:http'

const MAX_BODY = 1024 * 1024

interface Message {
  id?: string | number
  method?: string
  params?: { protocolVersion?: string; name?: string; arguments?: unknown }
}

export interface McpServer {
  name: string
  instructions: string
  tools: { name: string; description: string; inputSchema: unknown; annotations?: unknown }[]
  /** Answers `tools/call` on the response itself: now with sendResult(), or later as an event stream. */
  call: (name: unknown, args: unknown, id: string | number, res: ServerResponse) => void | Promise<void>
}

function send(res: ServerResponse, message: Record<string, unknown>): void {
  const body = JSON.stringify({ jsonrpc: '2.0', ...message })
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }).end(body)
}

export const sendResult = (res: ServerResponse, id: string | number, result: unknown): void => send(res, { id, result })

/** One request to an MCP server over streamable HTTP: JSON responses, no sessions, no server notifications. */
export async function serveMcp(server: McpServer, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method === 'DELETE') return void res.writeHead(200).end()
  if (req.method !== 'POST') return void res.writeHead(405, { allow: 'POST' }).end()
  let message: Message
  try {
    let size = 0
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      size += (chunk as Buffer).length
      if (size > MAX_BODY) throw new Error('too large')
      chunks.push(chunk as Buffer)
    }
    message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Message
    if (!message || typeof message !== 'object') throw new Error('not a message')
  } catch {
    return void res.writeHead(400).end()
  }
  const { id } = message
  if (id === undefined) return void res.writeHead(202).end() // a notification
  switch (message.method) {
    case 'initialize':
      return sendResult(res, id, {
        protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: server.name, version: '1.0.0' },
        instructions: server.instructions
      })
    case 'ping':
      return sendResult(res, id, {})
    case 'tools/list':
      return sendResult(res, id, { tools: server.tools })
    case 'tools/call':
      return server.call(message.params?.name, message.params?.arguments, id, res)
    default:
      return send(res, { id, error: { code: -32601, message: `Method not found: ${String(message.method)}` } })
  }
}
