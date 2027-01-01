import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import { NO_TUNING, type RulesSettings, type HeadroomOptions, type LoginSource, type ModelTuning, type SubscriptionId, type ApiSettings } from '@shared/ipc'
import type { AppliedRecord } from './clients/types'
import { DEFAULT_HEADROOM_OPTIONS, normalizeHeadroomOptions } from './compressors/headroom-options'
import { writeJsonAtomic } from './fsutil'
import { caFileIn } from './proxy/ca'
import { DEFAULT_CODEX_PORT, DEFAULT_PORT } from './proxy-env'

export interface ClientPrefs {
  enabled: boolean
  applied: AppliedRecord | null // what we last wrote into its config
}

/** The local subscription API (subscriptions/). */
export interface ApiPrefs {
  enabled: boolean
  port: number
  /** Bearer key callers must send; generated on first start. */
  key: string
  sources: Record<SubscriptionId, LoginSource>
  /** Per subscription: default model, reasoning level and other tool options, set on the API tab. */
  tuning: Record<SubscriptionId, ModelTuning>
  /** Agents for JetBrains AI Assistant (subscriptions/jetbrains.ts). */
  jetbrains: boolean
  /** Keep the latest API requests in memory for the API tab (subscriptions/requestlog.ts). */
  logRequests: boolean
  /** API requests may use the MCP servers connected on the Tools tab. */
  mcpTools: boolean
  /** What they may do with Basic Memory's notes. */
  memory: ApiSettings['memory']
  /** Local speech-to-text for /v1/audio/transcriptions (subscriptions/whisper.ts). */
  transcription: ApiSettings['transcription']
  /** The agents' vault set up on the API tab; `secret` is encrypted with the system keyring (subscriptions/vault-manager.ts). */
  vault: { enabled: boolean; url: string; clientId: string; secret: string; key: string; write: boolean; autoApprove: boolean; apiRequests: boolean }
}

export const DEFAULT_API_PORT = 8879

export interface Settings {
  proxyPort: number
  /** The proxy starts with the app: false after Stop. */
  proxyOn: boolean
  /** Keep the agents' latest requests in memory for the Requests tab (proxy/tap.ts). */
  logAgents: boolean
  /** The listener for Codex (upstream api.openai.com). */
  codexPort: number
  headroomUrl: string
  /** Flags for the headroom service we run. */
  headroom: HeadroomOptions
  /** Re-apply our settings when they disappear from a config we manage. */
  autoRepair: boolean
  checkIntervalSec: number
  clients: Record<string, ClientPrefs>
  api: ApiPrefs
  /** Rules for every project (integrations/rules.ts). */
  rules: RulesSettings
}

export const DEFAULT_SETTINGS: Settings = {
  proxyOn: true,
  logAgents: false,
  proxyPort: DEFAULT_PORT,
  codexPort: DEFAULT_CODEX_PORT,
  headroomUrl: 'http://127.0.0.1:6767',
  headroom: DEFAULT_HEADROOM_OPTIONS,
  autoRepair: true,
  checkIntervalSec: 60,
  clients: {},
  rules: { text: '', claude: false, codex: false, api: false },
  api: {
    enabled: false, port: DEFAULT_API_PORT, key: '', sources: { claude: 'existing', codex: 'existing', gemini: 'existing' },
    tuning: { claude: { ...NO_TUNING }, codex: { ...NO_TUNING }, gemini: { ...NO_TUNING } },
    jetbrains: false,
    logRequests: false,
    mcpTools: false,
    memory: 'off',
    transcription: { enabled: false, engine: 'whisper', model: 'small', device: 'cpu', threads: 0, language: '', voice: '', voicestudio: { url: 'http://127.0.0.1:3900', key: '' } },
    vault: { enabled: false, url: '', clientId: '', secret: '', key: '', write: false, autoApprove: false, apiRequests: false }
  }
}

/** App settings and per-client state in one JSON file under the app's userData dir. */
export class AppStore {
  private data: Settings = structuredClone(DEFAULT_SETTINGS)

  constructor(private readonly path: string) {}

  async load(): Promise<Settings> {
    try {
      const raw = JSON.parse(await fs.readFile(this.path, 'utf8')) as Partial<Settings> & { headroomLogMessages?: boolean; proxyEngine?: string; builtinOn?: boolean; caFile?: string }
      const { headroomLogMessages, proxyEngine, builtinOn, caFile: _mitmproxy, ...rest } = raw
      // Until 0.3 mitmproxy was the default and the proxy inside the app a choice.
      const proxyOn = raw.proxyOn ?? (proxyEngine !== 'builtin' || builtinOn !== false)
      const headroom = normalizeHeadroomOptions(raw.headroom)
      // 0.1 kept only this one flag at the top level
      if (raw.headroom === undefined && typeof headroomLogMessages === 'boolean') headroom.logMessages = headroomLogMessages
      const defaults = structuredClone(DEFAULT_SETTINGS)
      const tuning = Object.fromEntries(Object.entries(defaults.api.tuning).map(([id, t]) =>
        [id, { ...t, ...(raw.api?.tuning?.[id as SubscriptionId] ?? {}) }])) as ApiPrefs['tuning']
      const api = { ...defaults.api, ...(raw.api ?? {}), sources: { ...defaults.api.sources, ...(raw.api?.sources ?? {}) }, tuning,
        vault: { ...defaults.api.vault, ...(raw.api?.vault ?? {}) },
        transcription: { ...defaults.api.transcription, ...(raw.api?.transcription ?? {}),
          voicestudio: { ...defaults.api.transcription.voicestudio, ...(raw.api?.transcription?.voicestudio ?? {}) } } }
      this.data = { ...defaults, ...rest, proxyOn, rules: { ...defaults.rules, ...(raw.rules ?? {}) }, headroom, clients: { ...(raw.clients ?? {}) }, api }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error(`ignoring unreadable ${this.path}:`, err)
      }
    }
    return this.data
  }

  get settings(): Settings {
    return this.data
  }

  /** The proxy's CA certificate, for NODE_EXTRA_CA_CERTS. */
  get caFile(): string {
    return caFileIn(dirname(this.path))
  }

  client(id: string): ClientPrefs {
    return this.data.clients[id] ?? { enabled: false, applied: null }
  }

  async update(patch: Partial<Omit<Settings, 'clients'>>): Promise<void> {
    this.data = { ...this.data, ...patch }
    await writeJsonAtomic(this.path, this.data)
  }

  async updateClient(id: string, patch: Partial<ClientPrefs>): Promise<void> {
    this.data.clients[id] = { ...this.client(id), ...patch }
    await writeJsonAtomic(this.path, this.data)
  }
}
