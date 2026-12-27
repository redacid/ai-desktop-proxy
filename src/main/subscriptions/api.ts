import { EventEmitter } from 'node:events'
import { EFFORTS, VERBOSITY, type ApiSettings, type ApiState, type LoginSource, type ModelTuning, type SubscriptionId, type SubscriptionInfo, type VaultState } from '@shared/ipc'
import type { ProxyEnv } from '../proxy-env'
import type { ApiPrefs } from '../store'
import { ask, MODEL_NAME, SUBSCRIPTION_IDS, type LocalServer } from './cli'
import type { JetbrainsAgents } from './jetbrains'
import type { Subscriptions } from './logins'
import { noteRoute } from './requestlog'
import { ApiServer, newKey } from './server'
import { PIPER_VOICE, type Piper } from './piper'
import { localVaultUrl } from './vault-agents'
import type { VaultManager } from './vault-manager'
import { Whisper, WHISPER_DEVICES, WHISPER_MODELS } from './whisper'

/** How long a subscription check (versions, logins, Codex's models) stays fresh. */
const INFO_TTL_MS = 60_000
/** Longest agent loop (a request with functions and its follow-ups) one tool process may run. */
const SESSION_TIMEOUT_MS = 2 * 60 * 60_000

/** VoiceStudioRed's base address without a trailing slash or /v1, or null when it is not an http(s) URL. */
export function voiceStudioUrl(value: string): string | null {
  try {
    const url = new URL(value.trim())
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search) return null
    return url.href.replace(/\/+$/, '').replace(/\/v1$/, '')
  } catch { return null }
}

/** Checks the API settings from the API tab; returns an error message or null. */
export function validateApiSettings(s: ApiSettings, taken: { port: number; what: string }[]): string | null {
  if (!Number.isInteger(s.port) || s.port < 1024 || s.port > 65535) return 'API port must be a whole number from 1024 to 65535'
  if (typeof s.jetbrains !== 'boolean') return 'invalid JetBrains agents setting'
  if (typeof s.logRequests !== 'boolean') return 'invalid request log setting'
  if (typeof s.mcpTools !== 'boolean' || !['off', 'read', 'write'].includes(s.memory)) return 'invalid MCP servers setting'
  const t = s.transcription
  if (typeof t?.enabled !== 'boolean' || !WHISPER_MODELS.includes(t.model) || !WHISPER_DEVICES.includes(t.device)
    || !Number.isInteger(t.threads) || t.threads < 0 || t.threads > 1024 || typeof t.language !== 'string' || !/^([a-z]{2,3})?$/.test(t.language)
    || !['whisper', 'voicestudio'].includes(t.engine) || typeof t.voicestudio?.url !== 'string' || typeof t.voicestudio.key !== 'string') {
    return 'invalid audio transcription setting'
  }
  if (typeof t.voice !== 'string' || (t.voice && !PIPER_VOICE.test(t.voice))) return 'invalid Piper voice'
  if (t.engine === 'voicestudio' && !voiceStudioUrl(t.voicestudio.url)) return 'VoiceStudioRed address must be an http(s) URL such as http://127.0.0.1:3900'
  if (/[\s]/.test(t.voicestudio.key)) return 'the VoiceStudioRed API key must not contain spaces'
  const clash = taken.find((t) => t.port === s.port)
  if (clash) return `the API port is already used by ${clash.what}`
  for (const id of SUBSCRIPTION_IDS) {
    if (!['existing', 'app'].includes(s.sources?.[id])) return `unknown login choice for ${id}`
    const t = s.tuning?.[id]
    if (!t) return `missing model settings for ${id}`
    // These go on the tool's command line: only known values, and model names that cannot be read as options.
    if (typeof t.model !== 'string' || (t.model && !MODEL_NAME.test(t.model))) return `invalid default model for ${id}`
    if (t.effort !== '' && !EFFORTS[id].includes(t.effort)) return `invalid reasoning level for ${id}`
    if (t.verbosity !== '' && (id !== 'codex' || !VERBOSITY.includes(t.verbosity))) return `invalid verbosity for ${id}`
    if (typeof t.fast !== 'boolean' || (t.fast && id !== 'codex')) return `invalid Fast setting for ${id}`
  }
  return null
}

/**
 * The asked model when the login offers it (or the offer is unknown), otherwise the default from the API tab.
 * Codex agents in IDEs pick from their own model list, which a ChatGPT login may not have ("model is not
 * supported when using Codex with a ChatGPT account").
 */
export function chooseModel(asked: string, offered: string[], fallback: string): string {
  return !offered.length || offered.includes(asked) || !fallback ? asked : fallback
}

export interface SubscriptionApiDeps {
  prefs: () => ApiPrefs
  save: (prefs: ApiPrefs) => Promise<void>
  subscriptions: Subscriptions
  /** Why the port is taken (the process holding it), for the error shown on the tab. */
  portOwner: (port: number) => Promise<string | null>
  version?: string
  /** Our proxy's route for this tool when the proxy is up, or null to go direct. */
  route?: (id: SubscriptionId) => Promise<ProxyEnv | null>
  /** How a container exposes the API; unset on the desktop (127.0.0.1 and local Host names only). */
  exposure?: ApiExposure
  /** Desktop only: the JetBrains agents' entries, kept in step with the settings. */
  jetbrains?: JetbrainsAgents
  /** Runs the local Whisper for /v1/audio/transcriptions. */
  whisper?: Whisper
  /** Runs Piper for /v1/audio/speech. */
  piper?: Piper
  /** CPUs and NVIDIA GPU for the Audio transcription card. */
  hardware?: () => Promise<{ cpus: number; gpu: string | null }>
  /** The MCP servers connected to this tool on the Tools tab. */
  mcpServers?: (id: SubscriptionId) => Promise<LocalServer[]>
  /** The user's shared rules for this tool's answers (integrations/rules.ts); '' for none. */
  rules?: (id: SubscriptionId, codexHome: string | undefined) => string
  /** The agents' vault behind /mcp/vault. */
  vault?: VaultManager
}

export interface ApiExposure {
  /** Address to listen on, e.g. 0.0.0.0 in a pod. */
  host: string
  /** Host names accepted besides 127.0.0.1/localhost (ingress and Service names). */
  allowedHosts: string[]
  /** The address callers use, shown on the API tab instead of http://127.0.0.1:<port>. */
  publicUrl?: string
}

/** The API server, its settings and the subscriptions behind it, as one piece for the main process. */
export class SubscriptionApi extends EventEmitter {
  readonly server: ApiServer
  private error: string | null = null
  private jetbrainsError: string | null = null
  private infos: { at: number; sources: string; list: SubscriptionInfo[] } | null = null

  constructor(private readonly deps: SubscriptionApiDeps) {
    super()
    this.server = new ApiServer({
      key: () => this.deps.prefs().key,
      anthropicApiKey: process.env.ADP_ANTHROPIC_API_KEY,
      version: deps.version,
      allowedHosts: deps.exposure?.allowedHosts,
      transcription: () => {
        const { enabled, engine, model, device, threads, language, voice, voicestudio } = this.deps.prefs().transcription
        if (!enabled) return null
        if (engine === 'voicestudio') {
          const url = voiceStudioUrl(voicestudio.url)
          return url ? { engine, url, key: voicestudio.key, language } : null
        }
        return this.deps.whisper ? { engine, model, device, threads, language, voice: this.deps.piper ? voice : '' } : null
      },
      transcribe: (config, audio, filename, opts) => {
        noteRoute(`whisper/${config.model}${config.device === 'cuda' ? ' (GPU)' : ''}`, 'local')
        return this.deps.whisper!.transcribe(config, audio, filename, opts)
      },
      speak: (voice, text, opts) => {
        noteRoute(`piper/${voice}`, 'local')
        return this.deps.piper!.speak(voice, text, opts)
      },
      vault: () => this.deps.vault?.current ?? null,
      models: async () => (await this.subscriptionInfos()).flatMap((s) =>
        s.program && s.loggedIn !== false ? [{ id: s.id, owner: s.id }, ...s.models.map((m) => ({ id: m.id, owner: s.id }))] : []),
      answer: async (id, model, messages, onDelta, signal, mcpUrl) => {
        const program = await this.deps.subscriptions.program(id)
        if (!program) throw new Error(`${id} is not installed`)
        const { sources, tuning } = this.deps.prefs()
        const source = sources[id]
        const ran = await this.model(id, model)
        const proxy = (await this.deps.route?.(id)) ?? null
        noteRoute(ran, proxy ? 'proxy' : 'direct')
        const vault = this.deps.vault?.current
        const env = await this.deps.subscriptions.environment(id, source)
        return ask(id, {
          // Settings from the API tab, not from the request: the request picks only the model.
          program, model: ran, messages, onDelta, signal, tuning: tuning[id],
          env, rules: this.deps.rules?.(id, env.CODEX_HOME),
          proxy,
          servers: this.deps.prefs().mcpTools ? await this.deps.mcpServers?.(id) : [],
          vault: vault?.apiRequests ? { url: localVaultUrl(this.deps.prefs().port), key: vault.key } : null,
          // With the caller's functions the process lives for the whole agent loop; the bridge stops it when idle.
          ...(mcpUrl ? { mcpUrl, timeoutMs: SESSION_TIMEOUT_MS } : {})
        })
      }
    })
    this.server.on('change', () => this.emit('change'))
    this.deps.subscriptions.onChange = (finished) => {
      if (finished) this.infos = null
      this.emit('change')
    }
  }

  /** The model a request runs with (see chooseModel). */
  private async model(id: SubscriptionId, asked: string): Promise<string> {
    const fallback = this.deps.prefs().tuning[id].model || (await this.defaultModel(id))
    if (!asked || id !== 'codex') return asked || fallback
    const offered = (await this.subscriptionInfos()).find((s) => s.id === id)?.models.map((m) => m.id.split('/').slice(1).join('/')) ?? []
    return chooseModel(asked, offered, fallback)
  }

  /** Codex's default in its config may be one a ChatGPT login cannot use: take the first it lists. */
  private async defaultModel(id: SubscriptionId): Promise<string> {
    if (id !== 'codex') return ''
    const info = (await this.subscriptionInfos()).find((s) => s.id === id)
    return info?.models[0]?.id.split('/').slice(1).join('/') ?? ''
  }

  private async subscriptionInfos(force = false): Promise<SubscriptionInfo[]> {
    const sources = JSON.stringify(this.deps.prefs().sources)
    if (!force && this.infos && this.infos.sources === sources && Date.now() - this.infos.at < INFO_TTL_MS) {
      // Logins going on change faster than the cache: take them fresh.
      return this.infos.list.map((s) => ({ ...s, login: this.deps.subscriptions.flow(s.id) }))
    }
    const list = await this.deps.subscriptions.all(this.deps.prefs().sources)
    this.infos = { at: Date.now(), sources, list }
    return list
  }

  async state(force = false): Promise<ApiState> {
    const { key, vault, ...prefs } = this.deps.prefs()
    const base = this.deps.exposure?.publicUrl?.replace(/\/+$/, '') || `http://127.0.0.1:${prefs.port}`
    return {
      ...prefs,
      key,
      listening: this.server.listening,
      error: this.error,
      baseUrl: `${base}/v1`,
      docsUrl: `${base}/docs`,
      active: this.server.active,
      served: this.server.served,
      lastError: this.server.lastError,
      subscriptions: await this.subscriptionInfos(force),
      jetbrainsError: this.jetbrainsError,
      hardware: (await this.deps.hardware?.()) ?? { cpus: 0, gpu: null },
      vault: await this.vaultState(base, vault)
    }
  }

  private async vaultState(base: string, vault: ApiPrefs['vault']): Promise<VaultState> {
    const state = this.deps.vault?.state() ?? { managed: false, enabled: false, url: vault.url, clientId: vault.clientId, saved: false, key: '', write: false, autoApprove: false, apiRequests: false, accounts: null, error: null }
    const agents = await this.deps.vault?.agents?.state(localVaultUrl(this.deps.prefs().port), state.key)
    return { ...state, mcpUrl: `${base}/mcp/vault`, agents: agents ?? null }
  }

  /** Starts or stops the server to match the settings; a key is made on first use. */
  async apply(): Promise<void> {
    const prefs = this.deps.prefs()
    if (!prefs.key) await this.deps.save({ ...prefs, key: newKey() })
    // Here, not in the constructor: the settings are loaded only after that.
    this.server.log.enabled = prefs.logRequests
    this.error = null
    if (!prefs.enabled) {
      await this.server.stop()
      await this.syncJetbrains()
      return
    }
    try {
      await this.server.start(prefs.port, this.deps.exposure?.host)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      const owner = code === 'EADDRINUSE' ? await this.deps.portOwner(prefs.port).catch(() => null) : null
      this.error = code === 'EADDRINUSE'
        ? `port ${prefs.port} is taken${owner ? ` by ${owner}` : ''}; choose another port`
        : (err as Error).message
    }
    await this.syncJetbrains()
    this.emit('change')
  }

  /** Writes the JetBrains agents while the API and the setting are on, with the current address, key and model. */
  private async syncJetbrains(): Promise<void> {
    const { jetbrains } = this.deps
    if (!jetbrains) return
    const prefs = this.deps.prefs()
    try {
      await jetbrains.apply(prefs.enabled && prefs.jetbrains
        ? { base: `http://127.0.0.1:${prefs.port}`, key: prefs.key,
            claudeConfigDir: this.deps.subscriptions.claudeConfigDir(prefs.sources.claude), codexModel: prefs.tuning.codex.model || (await this.defaultModel('codex')) }
        : null)
      this.jetbrainsError = null
    } catch (err) {
      this.jetbrainsError = (err as Error).message
    }
  }

  async save(settings: ApiSettings): Promise<void> {
    const prefs = this.deps.prefs()
    const sources = Object.fromEntries(SUBSCRIPTION_IDS.map((id) => [id, settings.sources[id]])) as Record<SubscriptionId, LoginSource>
    const tuning = Object.fromEntries(SUBSCRIPTION_IDS.map((id) => {
      const { model, effort, verbosity, fast } = settings.tuning[id]
      return [id, { model, effort, verbosity, fast }]
    })) as Record<SubscriptionId, ModelTuning>
    await this.deps.save({ ...prefs, enabled: settings.enabled, port: settings.port, sources, tuning, jetbrains: settings.jetbrains, logRequests: settings.logRequests, mcpTools: settings.mcpTools, memory: settings.memory,
      transcription: (({ enabled, engine, model, device, threads, language, voice, voicestudio }) => ({
        enabled, engine, model, device, threads, language, voice, voicestudio: { url: voicestudio.url.trim(), key: voicestudio.key }
      }))(settings.transcription) })
    this.server.log.enabled = settings.logRequests
    this.infos = null
    if (prefs.enabled !== settings.enabled || prefs.port !== settings.port || (settings.enabled && !this.server.listening)) await this.apply()
    else {
      await this.syncJetbrains()
      this.emit('change')
    }
  }

  /** Forgets cached checks, e.g. after a logout or an install. */
  invalidate(): void {
    this.infos = null
    this.emit('change')
  }

  async regenerateKey(): Promise<void> {
    await this.deps.save({ ...this.deps.prefs(), key: newKey() })
    await this.syncJetbrains()
    this.emit('change')
  }

  async stop(): Promise<void> {
    this.deps.subscriptions.stopAll()
    await this.server.stop()
  }
}
