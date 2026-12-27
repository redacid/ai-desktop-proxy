import type { VaultManager } from './vault-manager'
import { describe, expect, it } from 'vitest'
import { NO_TUNING } from '@shared/ipc'
import type { ApiPrefs } from '../store'
import { chooseModel, SubscriptionApi, validateApiSettings, voiceStudioUrl } from './api'
import type { Subscriptions } from './logins'

const sources = { claude: 'existing', codex: 'app', gemini: 'existing' } as const
const tuning = { claude: { ...NO_TUNING }, codex: { ...NO_TUNING }, gemini: { ...NO_TUNING } }
const transcription = { enabled: false, engine: 'whisper', model: 'small', device: 'cpu', threads: 0, language: '', voice: '', voicestudio: { url: 'http://127.0.0.1:3900', key: '' } } as const

describe('validateApiSettings', () => {
  it('accepts a free port and known login choices', () => {
    expect(validateApiSettings({ enabled: true, port: 8879, sources, tuning, jetbrains: false, logRequests: false, mcpTools: false, memoryWrite: false, transcription }, [{ port: 8877, what: 'the proxy' }])).toBeNull()
  })
  it('refuses ports out of range or used by the proxy, Codex listener or headroom', () => {
    expect(validateApiSettings({ enabled: true, port: 80, sources, tuning, jetbrains: false, logRequests: false, mcpTools: false, memoryWrite: false, transcription }, [])).toMatch(/1024/)
    expect(validateApiSettings({ enabled: true, port: 8877, sources, tuning, jetbrains: false, logRequests: false, mcpTools: false, memoryWrite: false, transcription }, [{ port: 8877, what: 'the proxy' }])).toBe('the API port is already used by the proxy')
  })
  it('refuses an unknown login choice', () => {
    expect(validateApiSettings({ enabled: true, port: 8879, sources: { ...sources, gemini: 'other' as 'app' }, tuning, jetbrains: false, logRequests: false, mcpTools: false, memoryWrite: false, transcription }, [])).toMatch(/gemini/)
  })
  it('accepts each tool\'s own options and refuses the rest', () => {
    const ok = { ...tuning, claude: { ...NO_TUNING, model: 'opus', effort: 'max' }, codex: { model: 'gpt-6-sol', effort: 'ultra', verbosity: 'low', fast: true } }
    expect(validateApiSettings({ enabled: true, port: 8879, sources, tuning: ok, jetbrains: false, logRequests: false, mcpTools: false, memoryWrite: false, transcription }, [])).toBeNull()
    const bad = (id: 'claude' | 'codex' | 'gemini', t: object): string | null =>
      validateApiSettings({ enabled: true, port: 8879, sources, tuning: { ...tuning, [id]: { ...NO_TUNING, ...t } }, jetbrains: false, logRequests: false, mcpTools: false, memoryWrite: false, transcription }, [])
    expect(bad('claude', { effort: 'ultra' })).toMatch(/reasoning level/)
    expect(bad('gemini', { effort: 'low' })).toMatch(/reasoning level/)
    expect(bad('claude', { verbosity: 'low' })).toMatch(/verbosity/)
    expect(bad('claude', { fast: true })).toMatch(/Fast/)
    expect(bad('codex', { model: '--dangerously-bypass-approvals-and-sandbox' })).toMatch(/default model/)
    expect(validateApiSettings({ enabled: true, port: 8879, sources, tuning, jetbrains: 'yes' as unknown as boolean, logRequests: false, mcpTools: false, memoryWrite: false, transcription }, [])).toMatch(/JetBrains/)
    expect(validateApiSettings({ enabled: true, port: 8879, sources, tuning, jetbrains: false, logRequests: false, mcpTools: false, memoryWrite: false, transcription: { ...transcription, enabled: true, model: 'huge' as 'small' } }, [])).toMatch(/transcription/)
    for (const bad of [{ device: 'rocm' }, { threads: -1 }, { threads: 1.5 }, { language: 'ukrainian' }, { engine: 'piper' },
      { engine: 'voicestudio', voicestudio: { url: 'ftp://host', key: '' } }, { voicestudio: { url: 'http://127.0.0.1:3900', key: 'a b' } }, { voice: '../../etc/passwd' }, { voice: 'uk_UA-lada' }]) {
      expect(validateApiSettings({ enabled: true, port: 8879, sources, tuning, jetbrains: false, logRequests: false, mcpTools: false, memoryWrite: false, transcription: { ...transcription, ...bad } as typeof transcription }, [])).toMatch(/transcription|VoiceStudioRed|Piper/)
    }
    expect(validateApiSettings({ enabled: true, port: 8879, sources, tuning, jetbrains: false, logRequests: false, mcpTools: false, memoryWrite: false, transcription: { ...transcription, device: 'cuda', threads: 8, language: 'uk' } as unknown as typeof transcription }, [])).toBeNull()
  })
})

describe('chooseModel', () => {
  it('keeps a model the login offers and replaces one it does not', () => {
    expect(chooseModel('gpt-6-sol', ['gpt-6-sol', 'gpt-6-luna'], 'gpt-6-luna')).toBe('gpt-6-sol')
    expect(chooseModel('gpt-6.2-sol', ['gpt-6-sol', 'gpt-6-luna'], 'gpt-6-luna')).toBe('gpt-6-luna')
    expect(chooseModel('gpt-6.2-sol', [], 'gpt-6-luna')).toBe('gpt-6.2-sol')
    expect(chooseModel('gpt-6.2-sol', ['gpt-6-sol'], '')).toBe('gpt-6.2-sol')
  })
})

describe('SubscriptionApi request log', () => {
  it('takes the setting when it applies the settings, which are loaded after it is made', async () => {
    let prefs: ApiPrefs = { enabled: false, port: 8879, key: 'k', sources, tuning, jetbrains: false, logRequests: false, mcpTools: false, memoryWrite: false, transcription,
      vault: { enabled: false, url: '', clientId: '', secret: '', key: '', write: false, autoApprove: false, apiRequests: false } }
    const api = new SubscriptionApi({
      prefs: () => prefs, save: async (p) => { prefs = p }, subscriptions: {} as Subscriptions, portOwner: async () => null
    })
    prefs = { ...prefs, logRequests: true }
    await api.apply()
    expect(api.server.log.enabled).toBe(true)
  })
})

describe('the vault in the server build', () => {
  it('is copied with the public address, while the agents beside the app use the loopback one', async () => {
    const asked: string[] = []
    const vault = {
      state: () => ({ managed: true, enabled: true, key: 'vault-key' }),
      agents: { state: async (url: string, key: string) => { asked.push(url, key); return { claude: 'off', codex: 'on' } } }
    } as unknown as VaultManager
    const api = new SubscriptionApi({ prefs: () => ({ port: 8879 }) as ApiPrefs, vault, subscriptions: {} } as unknown as ConstructorParameters<typeof SubscriptionApi>[0])
    expect(await api['vaultState']('https://api.example.com', {} as ApiPrefs['vault'])).toMatchObject({ mcpUrl: 'https://api.example.com/mcp/vault', agents: { claude: 'off', codex: 'on' } })
    expect(asked).toEqual(['http://127.0.0.1:8879/mcp/vault', 'vault-key'])
  })
})

describe('voiceStudioUrl', () => {
  it('keeps the base address of an http(s) URL', () => {
    expect(voiceStudioUrl(' http://127.0.0.1:3900/v1/ ')).toBe('http://127.0.0.1:3900')
    expect(voiceStudioUrl('https://abc-3900.proxy.runpod.net')).toBe('https://abc-3900.proxy.runpod.net')
    expect(voiceStudioUrl('file:///etc')).toBeNull()
    expect(voiceStudioUrl('http://user:pw@host')).toBeNull()
  })
})
