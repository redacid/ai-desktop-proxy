import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { CliError } from './cli'
import { ApiServer, hostAllowed, parseModel, readImage, readMessages, readTools, type AnswerFn, type AudioRoute } from './server'

const KEY = 'adp-test-key'
let server: ApiServer | null = null

async function start(answer: AnswerFn): Promise<string> {
  server = new ApiServer({ key: () => KEY, answer, models: async () => [{ id: 'claude', owner: 'claude' }, { id: 'claude/sonnet', owner: 'claude' }] })
  await server.start(0)
  return `http://127.0.0.1:${server.port}/v1`
}

const post = (url: string, body: unknown, key = KEY): Promise<Response> =>
  fetch(`${url}/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })

afterEach(async () => {
  await server?.stop()
  server = null
})

describe('parseModel and readMessages', () => {
  it('splits subscription and model', () => {
    expect(parseModel('codex/gpt-6.1-terra')).toEqual({ id: 'codex', model: 'gpt-6.1-terra' })
    expect(parseModel('gemini')).toEqual({ id: 'gemini', model: '' })
    expect(parseModel('llama-3')).toBeNull()
    expect(parseModel('gpt-5.5')).toEqual({ id: 'codex', model: 'gpt-5.5' })
    expect(parseModel('claude-opus-4-7[1m]')).toEqual({ id: 'claude', model: 'claude-opus-4-7' })
    expect(parseModel('claude/--tools=Bash')).toBeNull()
  })
  it('accepts text parts, refuses images and reads functions', () => {
    expect(readMessages({ messages: [{ role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }] }))
      .toEqual([{ role: 'user', content: 'ab' }])
    expect(readTools({ tools: [{}] })).toMatch(/type "function"/)
    expect(readTools({ tools: [{ type: 'function', function: { name: 'f' } }] })).toEqual([{ name: 'f', description: '', parameters: { type: 'object', properties: {} } }])
    expect(readMessages({ messages: [{ role: 'user', content: [{ type: 'image_url' }] }] })).toMatch(/image_url.url/)
    expect(readMessages({ messages: [{ role: 'user', content: [{ type: 'input_audio' }] }] })).toMatch(/not supported/)
    expect(readMessages({ messages: [{ role: 'system', content: 'x' }] })).toMatch(/user message/)
  })
})

describe('images', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo='
  it('marks images in place and keeps their data', () => {
    expect(readMessages({ messages: [
      { role: 'user', content: [{ type: 'text', text: 'Compare ' }, { type: 'image_url', image_url: { url: png } }] },
      { role: 'user', content: [{ type: 'text', text: 'and ' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/\n4AAQ' } }] }
    ] })).toEqual([
      { role: 'user', content: 'Compare [image 1]', images: [{ mediaType: 'image/png', data: 'iVBORw0KGgo=' }] },
      { role: 'user', content: 'and [image 2]', images: [{ mediaType: 'image/jpeg', data: '/9j/4AAQ' }] }
    ])
  })
  it('refuses web URLs and other formats', () => {
    expect(readImage({ image_url: { url: 'https://example.com/a.png' } })).toMatch(/data: URLs/)
    expect(readImage({ image_url: { url: 'data:image/svg+xml;base64,PHN2Zz4=' } })).toMatch(/PNG, JPEG, GIF or WebP/)
  })
  it('answers images with Claude and Codex only', async () => {
    const url = await start(async () => ({ text: 'red', usage: { inputTokens: 0, outputTokens: 0 }, finish: 'stop' }))
    const body = (model: string): object => ({ model, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: png } }, { type: 'text', text: 'Colour?' }] }] })
    expect((await post(url, body('codex'))).status).toBe(200)
    expect((await post(url, body('gemini'))).status).toBe(400)
  })
})

describe('ApiServer', () => {
  it('refuses requests without the key', async () => {
    const url = await start(async () => ({ text: '', usage: { inputTokens: 0, outputTokens: 0 }, finish: 'stop' }))
    expect((await fetch(`${url}/models`)).status).toBe(401)
    expect((await post(url, {}, 'wrong')).status).toBe(401)
  })

  it('lists models', async () => {
    const url = await start(async () => ({ text: '', usage: { inputTokens: 0, outputTokens: 0 }, finish: 'stop' }))
    const res = await fetch(`${url}/models`, { headers: { authorization: `Bearer ${KEY}` } })
    expect((await res.json() as { data: { id: string }[] }).data.map((m) => m.id)).toEqual(['claude', 'claude/sonnet'])
  })

  it('answers a chat completion with the chosen subscription and model', async () => {
    const asked: unknown[] = []
    const url = await start(async (id, model, messages) => {
      asked.push({ id, model, messages })
      return { text: 'pong', usage: { inputTokens: 5, outputTokens: 1 }, finish: 'stop' }
    })
    const res = await post(url, { model: 'claude/sonnet', messages: [{ role: 'user', content: 'ping' }] })
    const body = await res.json() as { choices: { message: { content: string } }[]; usage: { total_tokens: number } }
    expect(res.status).toBe(200)
    expect(body.choices[0].message.content).toBe('pong')
    expect(body.usage.total_tokens).toBe(6)
    expect(asked).toEqual([{ id: 'claude', model: 'sonnet', messages: [{ role: 'user', content: 'ping' }] }])
    expect(server!.served).toBe(1)
  })

  it('streams server-sent events', async () => {
    const url = await start(async (_id, _model, _messages, onDelta) => {
      onDelta('po')
      onDelta('ng')
      return { text: 'pong', usage: { inputTokens: 1, outputTokens: 1 }, finish: 'stop' }
    })
    const res = await post(url, { model: 'claude', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'ping' }] })
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    const events = (await res.text()).split('\n\n').filter(Boolean).map((e) => e.replace(/^data: /, ''))
    expect(events[events.length - 1]).toBe('[DONE]')
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e) as { choices: { delta: { content?: string }; finish_reason: string | null }[]; usage?: unknown })
    expect(chunks.flatMap((c) => c.choices.map((x) => x.delta.content ?? '')).join('')).toBe('pong')
    expect(chunks.some((c) => c.choices[0]?.finish_reason === 'stop')).toBe(true)
    expect(chunks[chunks.length - 1].usage).toBeTruthy()
  })

  it('maps tool errors to HTTP errors', async () => {
    const url = await start(async () => { throw new CliError('Codex CLI: usage limit reached', 'limit') })
    const res = await post(url, { model: 'codex', messages: [{ role: 'user', content: 'ping' }] })
    expect(res.status).toBe(429)
    expect((await res.json() as { error: { message: string } }).error.message).toContain('usage limit')
    expect(server!.lastError).toContain('usage limit')
    expect((await post(url, { model: 'llama-3', messages: [{ role: 'user', content: 'x' }] })).status).toBe(404)
  })

  it('serves the OpenAPI description and Swagger UI without the key', async () => {
    const url = await start(async () => ({ text: '', usage: { inputTokens: 0, outputTokens: 0 }, finish: 'stop' }))
    const root = url.replace(/\/v1$/, '')
    const spec = await (await fetch(`${root}/openapi.json`)).json() as {
      openapi: string; servers: { url: string }[]; paths: Record<string, unknown>
      components: { schemas: { ChatCompletionRequest: { properties: { model: { examples: string[] } } } } }
    }
    expect(spec.openapi).toBe('3.1.0')
    expect(spec.servers[0].url).toBe(url)
    expect(Object.keys(spec.paths)).toEqual(['/models', '/chat/completions', '/messages', '/messages/count_tokens', '/responses', '/audio/transcriptions', '/audio/speech', '/mcp/vault'])
    for (const path of ['/messages', '/messages/count_tokens']) {
      expect(spec.paths[path]).toMatchObject({ post: { parameters: expect.arrayContaining([
        expect.objectContaining({ name: 'anthropic-beta', in: 'header' })
      ]), security: expect.arrayContaining([{ nativeGatewayKey: [], bearer: [] }, { nativeGatewayKey: [], apiKey: [] }]) } })
    }
    // Without the key the spec does not tell which subscriptions are logged in.
    expect(spec.components.schemas.ChatCompletionRequest.properties.model.examples).toEqual(['claude/sonnet', 'codex', 'gemini/pro'])
    const keyed = await (await fetch(`${root}/openapi.json`, { headers: { authorization: `Bearer ${KEY}` } })).json() as typeof spec
    expect(keyed.components.schemas.ChatCompletionRequest.properties.model.examples).toEqual(['claude', 'claude/sonnet'])
    const page = await fetch(`${root}/docs`)
    expect(page.headers.get('content-type')).toContain('text/html')
    const html = await page.text()
    expect(html).toContain('swagger-ui-bundle.js')
    expect(html).toMatch(/integrity="sha384-/)
    expect(html).toContain('"/openapi.json"')
    // Everything else still needs the key.
    expect((await fetch(`${url}/models`)).status).toBe(401)
  })

  it('describes the address an ingress name was reached by', async () => {
    server = new ApiServer({ key: () => KEY, answer: async () => ({ text: '', usage: { inputTokens: 0, outputTokens: 0 }, finish: 'stop' }),
      models: async () => [], allowedHosts: ['api.example.com'] })
    await server.start(0)
    const get = (host: string): Promise<{ status: number; body: string }> => new Promise((resolve, reject) => {
      request({ host: '127.0.0.1', port: server!.port!, path: '/openapi.json', headers: { host, 'x-forwarded-proto': 'https' } }, (res) => {
        let body = ''
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode!, body }))
      }).on('error', reject).end()
    })
    const via = await get('api.example.com')
    expect(JSON.parse(via.body).servers[0].url).toBe('https://api.example.com/v1')
    expect((await get('evil.example')).status).toBe(421)
  })

  it('refuses requests addressed to another host name (DNS rebinding)', async () => {
    expect(hostAllowed('127.0.0.1:8879', 8879)).toBe(true)
    expect(hostAllowed('LOCALHOST:8879', 8879)).toBe(true)
    expect(hostAllowed('evil.example:8879', 8879)).toBe(false)
    expect(hostAllowed('127.0.0.1:9999', 8879)).toBe(false)
    expect(hostAllowed(undefined, 8879)).toBe(false)
    // A container adds the names its ingress and Service use; local names stay as strict as before.
    const extra = ['api.example.com', 'ai-desktop-proxy.ai.svc']
    expect(hostAllowed('api.example.com', 8879, extra)).toBe(true)
    expect(hostAllowed('API.example.com:443', 8879, extra)).toBe(true)
    expect(hostAllowed('ai-desktop-proxy.ai.svc:8879', 8879, extra)).toBe(true)
    expect(hostAllowed('evil.example', 8879, extra)).toBe(false)
    expect(hostAllowed('api.example.com.evil.example', 8879, extra)).toBe(false)
    expect(hostAllowed('127.0.0.1:9999', 8879, extra)).toBe(false)
    const url = await start(async () => ({ text: '', usage: { inputTokens: 0, outputTokens: 0 }, finish: 'stop' }))
    const { request } = await import('node:http')
    const status = await new Promise<number>((resolve) => {
      request(`${url}/models`, { headers: { host: `evil.example:${server!.port}`, authorization: `Bearer ${KEY}` } }, (res) => resolve(res.statusCode ?? 0)).end()
    })
    expect(status).toBe(421)
  })

  it('reports a taken port', async () => {
    await start(async () => ({ text: '', usage: { inputTokens: 0, outputTokens: 0 }, finish: 'stop' }))
    const other = new ApiServer({ key: () => KEY, answer: async () => ({ text: '', usage: { inputTokens: 0, outputTokens: 0 }, finish: 'stop' }), models: async () => [] })
    await expect(other.start(server!.port!)).rejects.toMatchObject({ code: 'EADDRINUSE' })
  })
})

describe('POST /v1/audio/transcriptions', () => {
  const audio = (fields: Record<string, string>): FormData => {
    const form = new FormData()
    form.set('file', new Blob([Buffer.from('RIFFdata')], { type: 'audio/wav' }), 'note.wav')
    for (const [k, v] of Object.entries(fields)) form.append(k, v)
    return form
  }
  const send = (url: string, form: FormData): Promise<Response> =>
    fetch(`${url}/audio/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${KEY}` }, body: form })

  it('answers with the Whisper model set in the app, in the asked format, and logs the fields instead of the audio', async () => {
    let config: { engine: 'whisper'; model: 'small'; device: 'cpu'; threads: number; language: string; voice: string } | null = null
    const calls: { model: string; size: number; name: string; language: string; words: boolean }[] = []
    server = new ApiServer({
      key: () => KEY, answer: async () => { throw new Error('not used') }, models: async () => [],
      transcription: () => config,
      transcribe: async (c, data, name, opts) => {
        calls.push({ model: c.model, size: data.length, name, language: opts.language, words: opts.words })
        return { language: 'uk', duration: 1, segments: [{ id: 0, start: 0, end: 1, text: ' Привіт', tokens: [], temperature: 0, avg_logprob: 0, compression_ratio: 1, no_speech_prob: 0, words: [{ word: ' Привіт', start: 0, end: 1 }] }] }
      }
    } as ConstructorParameters<typeof ApiServer>[0])
    server.log.enabled = true
    await server.start(0)
    const url = `http://127.0.0.1:${server.port}/v1`
    const off = await send(url, audio({ model: 'whisper-1' }))
    expect(off.status).toBe(404)
    expect(((await off.json()) as { error: { message: string } }).error.message).toMatch(/turn it on on the API tab/)
    config = { engine: 'whisper', model: 'small', device: 'cpu', threads: 0, language: '', voice: '' }
    const json = await send(url, audio({ model: 'whisper-1', language: 'UK' }))
    expect(await json.json()).toEqual({ text: 'Привіт' })
    expect(calls[0]).toEqual({ model: 'small', size: 8, name: 'note.wav', language: 'uk', words: false })
    const srt = await send(url, audio({ response_format: 'srt' }))
    expect(srt.headers.get('content-type')).toContain('text/plain')
    expect(await srt.text()).toBe('1\n00:00:00,000 --> 00:00:01,000\nПривіт\n')
    const verbose = await (await send(url, audio({ response_format: 'verbose_json', 'timestamp_granularities[]': 'word' }))).json() as { words: unknown[]; segments?: unknown }
    expect(verbose.words).toHaveLength(1)
    expect(verbose.segments).toBeUndefined()
    expect(calls[2].words).toBe(true)
    expect((await send(url, audio({ response_format: 'mp3' }))).status).toBe(400)
    expect((await send(url, audio({ language: '--help' }))).status).toBe(400)
    // The language set in the app wins over the request's.
    config = { ...config, language: 'uk' }
    await send(url, audio({ language: 'ru' }))
    expect(calls.at(-1)!.language).toBe('uk')
    const entry = server.log.list().find((e) => e.status === 200 && e.model === 'whisper-1')!
    expect(entry.request).toBe('file: note.wav (8 bytes, audio/wav)\nmodel: whisper-1\nlanguage: UK')
  })
})

describe('speech through VoiceStudioRed', () => {
  it('forwards transcriptions and speech with its key and the app\'s language, and answers 404 for speech with Whisper', async () => {
    const seen: { path: string; auth: string | undefined; type: string | undefined; body: Buffer }[] = []
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      seen.push({ path: req.url ?? '', auth: req.headers.authorization, type: req.headers['content-type'], body: Buffer.concat(chunks) })
      if (req.url === '/v1/audio/speech') { res.writeHead(200, { 'content-type': 'audio/mpeg' }); res.end(Buffer.from([1, 2, 3, 4])) }
      else { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"text":"Привіт"}') }
    })
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r))
    const vs = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
    let route: AudioRoute = { engine: 'voicestudio', url: vs, key: 'vs-key', language: 'uk' }
    server = new ApiServer({ key: () => KEY, answer: async () => { throw new Error('not used') }, models: async () => [], transcription: () => route })
    server.log.enabled = true
    await server.start(0)
    const url = `http://127.0.0.1:${server.port}/v1`
    try {
      const form = new FormData()
      form.set('file', new Blob([Buffer.from('RIFFdata')], { type: 'audio/wav' }), 'note.wav')
      form.set('model', 'codex/gpt-6-sol')
      form.set('language', 'ru')
      const stt = await fetch(`${url}/audio/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${KEY}` }, body: form })
      expect(await stt.json()).toEqual({ text: 'Привіт' })
      expect(seen[0]).toMatchObject({ path: '/v1/audio/transcriptions', auth: 'Bearer vs-key' })
      const sent = await new Request('http://x/', { method: 'POST', headers: { 'content-type': seen[0].type! }, body: new Uint8Array(seen[0].body) }).formData()
      expect([sent.get('model'), sent.get('language'), (sent.get('file') as File).name]).toEqual(['whisper-1', 'uk', 'note.wav'])
      const tts = await fetch(`${url}/audio/speech`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'tts-1-hd', input: 'Привіт', voice: 'alloy' }) })
      expect(tts.headers.get('content-type')).toBe('audio/mpeg')
      expect([...new Uint8Array(await tts.arrayBuffer())]).toEqual([1, 2, 3, 4])
      expect(JSON.parse(seen[1].body.toString())).toEqual({ model: 'tts-1', input: 'Привіт', voice: 'alloy' })
      expect(server.log.list()[0].response).toBe('(audio/mpeg, 4 bytes)')
      route = { engine: 'whisper', model: 'small', device: 'cpu', threads: 0, language: '', voice: '' }
      const off = await fetch(`${url}/audio/speech`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: '{"input":"x"}' })
      expect(off.status).toBe(404)
      route = { engine: 'voicestudio', url: 'http://127.0.0.1:1', key: '', language: '' }
      const down = await fetch(`${url}/audio/speech`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: '{"input":"x"}' })
      expect(down.status).toBe(502)
    } finally {
      upstream.close()
    }
  })
})

describe('speech with Piper', () => {
  it('speaks with the voice set in the app, checks the options and sends audio back', async () => {
    const calls: { voice: string; text: string; speed: number; format: string }[] = []
    server = new ApiServer({
      key: () => KEY, answer: async () => { throw new Error('not used') }, models: async () => [],
      transcription: () => ({ engine: 'whisper', model: 'small', device: 'cpu', threads: 0, language: '', voice: 'uk_UA-lada-medium' }),
      speak: async (voice, text, opts) => { calls.push({ voice, text, speed: opts.speed, format: opts.format }); return Buffer.from([9, 8, 7]) }
    })
    await server.start(0)
    const speak = (body: object): Promise<Response> => fetch(`http://127.0.0.1:${server!.port}/v1/audio/speech`, {
      method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(body)
    })
    const mp3 = await speak({ model: 'tts-1', input: 'Привіт', voice: 'alloy' })
    expect(mp3.headers.get('content-type')).toBe('audio/mpeg')
    expect([...new Uint8Array(await mp3.arrayBuffer())]).toEqual([9, 8, 7])
    expect(calls[0]).toEqual({ voice: 'uk_UA-lada-medium', text: 'Привіт', speed: 1, format: 'mp3' })
    const wav = await speak({ input: 'x', response_format: 'wav', speed: 1.5 })
    expect(wav.headers.get('content-type')).toBe('audio/wav')
    expect(calls[1]).toMatchObject({ speed: 1.5, format: 'wav' })
    for (const bad of [{ input: '' }, { input: 'x', response_format: 'ogg' }, { input: 'x', speed: 9 }, { input: 'x', stream_format: 'sse' }]) {
      expect((await speak(bad)).status).toBe(400)
    }
  })
})

