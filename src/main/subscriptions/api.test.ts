import { describe, expect, it } from 'vitest'
import { validateApiSettings } from './api'

const sources = { claude: 'existing', codex: 'app', gemini: 'existing' } as const

describe('validateApiSettings', () => {
  it('accepts a free port and known login choices', () => {
    expect(validateApiSettings({ enabled: true, port: 8879, sources }, [{ port: 8877, what: 'the proxy' }])).toBeNull()
  })
  it('refuses ports out of range or used by the proxy, Codex listener or headroom', () => {
    expect(validateApiSettings({ enabled: true, port: 80, sources }, [])).toMatch(/1024/)
    expect(validateApiSettings({ enabled: true, port: 8877, sources }, [{ port: 8877, what: 'the proxy' }])).toBe('the API port is already used by the proxy')
  })
  it('refuses an unknown login choice', () => {
    expect(validateApiSettings({ enabled: true, port: 8879, sources: { ...sources, gemini: 'other' as 'app' } }, [])).toMatch(/gemini/)
  })
})
