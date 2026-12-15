import { describe, expect, it } from 'vitest'
import { NO_TUNING } from '@shared/ipc'
import { validateApiSettings } from './api'

const sources = { claude: 'existing', codex: 'app', gemini: 'existing' } as const
const tuning = { claude: { ...NO_TUNING }, codex: { ...NO_TUNING }, gemini: { ...NO_TUNING } }

describe('validateApiSettings', () => {
  it('accepts a free port and known login choices', () => {
    expect(validateApiSettings({ enabled: true, port: 8879, sources, tuning, jetbrains: false }, [{ port: 8877, what: 'the proxy' }])).toBeNull()
  })
  it('refuses ports out of range or used by the proxy, Codex listener or headroom', () => {
    expect(validateApiSettings({ enabled: true, port: 80, sources, tuning, jetbrains: false }, [])).toMatch(/1024/)
    expect(validateApiSettings({ enabled: true, port: 8877, sources, tuning, jetbrains: false }, [{ port: 8877, what: 'the proxy' }])).toBe('the API port is already used by the proxy')
  })
  it('refuses an unknown login choice', () => {
    expect(validateApiSettings({ enabled: true, port: 8879, sources: { ...sources, gemini: 'other' as 'app' }, tuning, jetbrains: false }, [])).toMatch(/gemini/)
  })
  it('accepts each tool\'s own options and refuses the rest', () => {
    const ok = { ...tuning, claude: { ...NO_TUNING, model: 'opus', effort: 'max' }, codex: { model: 'gpt-6-sol', effort: 'ultra', verbosity: 'low', fast: true } }
    expect(validateApiSettings({ enabled: true, port: 8879, sources, tuning: ok, jetbrains: false }, [])).toBeNull()
    const bad = (id: 'claude' | 'codex' | 'gemini', t: object): string | null =>
      validateApiSettings({ enabled: true, port: 8879, sources, tuning: { ...tuning, [id]: { ...NO_TUNING, ...t } }, jetbrains: false }, [])
    expect(bad('claude', { effort: 'ultra' })).toMatch(/reasoning level/)
    expect(bad('gemini', { effort: 'low' })).toMatch(/reasoning level/)
    expect(bad('claude', { verbosity: 'low' })).toMatch(/verbosity/)
    expect(bad('claude', { fast: true })).toMatch(/Fast/)
    expect(bad('codex', { model: '--dangerously-bypass-approvals-and-sandbox' })).toMatch(/default model/)
    expect(validateApiSettings({ enabled: true, port: 8879, sources, tuning, jetbrains: 'yes' as unknown as boolean }, [])).toMatch(/JetBrains/)
  })
})
