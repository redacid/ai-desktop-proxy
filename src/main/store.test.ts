import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_HEADROOM_OPTIONS } from './compressors/headroom-options'
import { AppStore } from './store'

describe('AppStore', () => {
  it('moves the old top-level headroomLogMessages into headroom options', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'cdp-store-')), 'state.json')
    await writeFile(path, JSON.stringify({ proxyPort: 9000, headroomLogMessages: true }))
    const store = new AppStore(path)
    const s = await store.load()
    expect(s.proxyPort).toBe(9000)
    expect(s.headroom).toEqual({ ...DEFAULT_HEADROOM_OPTIONS, logMessages: true })
    expect('headroomLogMessages' in s).toBe(false)
    await store.update({ checkIntervalSec: 30 })
    expect(JSON.parse(await readFile(path, 'utf8')).headroomLogMessages).toBeUndefined()
  })

  it('fills API settings from defaults and keeps saved login choices and model settings', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'cdp-store-')), 'state.json')
    await writeFile(path, JSON.stringify({ api: { enabled: true, sources: { codex: 'app' }, tuning: { codex: { effort: 'high', fast: true } } } }))
    const s = await new AppStore(path).load()
    const none = { model: '', effort: '', verbosity: '', fast: false }
    expect(s.api).toEqual({
      vault: { enabled: false, url: '', clientId: '', secret: '', key: '', write: false, autoApprove: false, apiRequests: false },
      enabled: true, port: 8879, key: '', sources: { claude: 'existing', codex: 'app', gemini: 'existing' },
      tuning: { claude: none, codex: { ...none, effort: 'high', fast: true }, gemini: none }, jetbrains: false, logRequests: false, mcpTools: false, memoryWrite: false,
      transcription: { enabled: false, engine: 'whisper', model: 'small', device: 'cpu', threads: 0, language: '', voice: '', voicestudio: { url: 'http://127.0.0.1:3900', key: '' } }
    })
  })
})
