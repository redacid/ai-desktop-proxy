import { describe, expect, it } from 'vitest'
import { compressorTarget, providerTarget } from './route'

// The cases of resources/mitmproxy/test_cdp_addon.py.
describe('proxy routing', () => {
  it('sends requests to the compressor with the path unchanged', () => {
    expect(compressorTarget('http://127.0.0.1:6767', 'claude', '/v1/messages?beta=true')).toEqual(
      { tls: false, host: '127.0.0.1', port: 6767, path: '/v1/messages?beta=true', hostHeader: null })
    expect(compressorTarget('https://h.example', 'codex', '/v1/responses')).toEqual(
      { tls: true, host: 'h.example', port: 443, path: '/v1/responses', hostHeader: 'api.openai.com' })
  })

  it('takes no unusable compressor address', () => {
    expect(compressorTarget('', 'claude', '/')).toBeNull()
    expect(compressorTarget('ftp://x', 'claude', '/')).toBeNull()
  })

  it('goes straight to each provider', () => {
    expect(providerTarget('claude', '/v1/messages', false)).toMatchObject({ tls: true, host: 'api.anthropic.com', path: '/v1/messages', hostHeader: null })
    expect(providerTarget('codex', '/v1/responses', false)).toMatchObject({ host: 'api.openai.com', path: '/v1/responses', hostHeader: 'api.openai.com' })
    expect(providerTarget('codex', '/v1/responses?x=1', true)).toMatchObject({ host: 'chatgpt.com', path: '/backend-api/codex/responses?x=1', hostHeader: 'chatgpt.com' })
    expect(providerTarget('codex', '/v10/responses', true)).toMatchObject({ host: 'api.openai.com', path: '/v10/responses' })
  })
})
