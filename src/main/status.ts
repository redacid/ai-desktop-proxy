import { EventEmitter } from 'node:events'
import type { AppStatus, CheckProgress, ClientInfo, ComponentStatus, CompressorInfo, CompressorStats, Health, ProxyInfo, SubscriptionInfo } from '@shared/ipc'

/** Combines component health: any down -> down, all ok -> ok, all unknown -> unknown, else degraded. */
export function overallHealth(parts: Health[]): Health {
  if (parts.includes('down')) return 'down'
  if (parts.every((p) => p === 'ok')) return 'ok'
  if (parts.every((p) => p === 'unknown')) return 'unknown'
  return 'degraded'
}

/** One line for the Clients card: problems with enabled clients first. */
export function clientsStatus(list: ClientInfo[]): ComponentStatus {
  const enabled = list.filter((c) => c.enabled)
  if (!enabled.length) return { health: 'ok', detail: 'no client is routed through the proxy' }
  const broken = enabled.filter((c) => c.state !== 'applied')
  if (broken.length) {
    return { health: 'degraded', detail: broken.map((c) => `${c.name}: ${c.state}`).join(', ') }
  }
  return { health: 'ok', detail: `routed: ${enabled.map((c) => c.name).join(', ')}` }
}

/** Client ids of the Overview for the subscription tools the API runs; Gemini is left out (headroom compresses only these). */
const API_CLIENTS: Partial<Record<SubscriptionInfo['id'], string>> = { claude: 'claude-code', codex: 'codex' }

/**
 * The server build has no client configs to route: the clients there are the tools the local API runs for each
 * request. Each is "routed" while the API sends it through our proxy (`routed[id]`), else it goes direct.
 */
export function apiClients(subs: SubscriptionInfo[], routed: Partial<Record<SubscriptionInfo['id'], boolean>>, checkedAt: string): ClientInfo[] {
  return subs.flatMap((s): ClientInfo[] => {
    const id = API_CLIENTS[s.id]
    if (!id) return []
    const base = { id, name: s.name, configPath: s.program ?? '', checkedAt }
    if (!s.program) return [{ ...base, enabled: false, state: 'missing', detail: 'not installed' }]
    const login = s.loggedIn ? `logged in${s.account ? ` as ${s.account}` : ''}` : s.loggedIn === false ? 'not logged in (API tab)' : 'login unknown'
    return [routed[s.id]
      ? { ...base, enabled: true, state: 'applied', detail: `API requests go through the proxy; ${login}` }
      : { ...base, enabled: false, state: 'absent', detail: `API requests go direct, not through this app's proxy; ${login}` }]
  })
}

/** One line for the Proxy card from what ProxyManager found. */
export function proxyStatus(info: ProxyInfo): ComponentStatus {
  const where = `127.0.0.1:${info.port}`
  if (info.listening) {
    if (info.unit === 'legacy') return { health: 'degraded', detail: `running from an older unit (claude-desktop-proxy or cdp.sh); apply to switch to ai-desktop-proxy` }
    if (info.unit === 'outdated') return { health: 'degraded', detail: `settings or app changed; apply to update the service` }
    if (!info.ours) {
      const who = info.owner ? `${info.owner.name} (pid ${info.owner.pid})` : 'another process'
      return { health: 'degraded', detail: `${where} is held by ${who}, not by our service; stop it, then Restart` }
    }
    if (!info.caExists) return { health: 'degraded', detail: 'CA certificate is missing' }
    if (!info.codexListening) return { health: 'degraded', detail: `listening on ${where}, but not on :${info.codexPort} for Codex; Restart` }
    return { health: 'ok', detail: `listening on ${where} and :${info.codexPort} (Codex)` }
  }
  if (info.engine === 'builtin') return { health: 'down', detail: info.failure ?? 'the built-in proxy is stopped' }
  if (!info.mitmdump) return { health: 'down', detail: 'mitmproxy is not installed' }
  if (info.unit === 'missing') return { health: 'down', detail: 'service is not set up' }
  return { health: 'down', detail: `service is stopped; nothing listens on ${where}` }
}

/** One line for the Compressor card: the /health result, explained with what is installed and who runs it. */
export function compressorStatus(info: CompressorInfo, health: ComponentStatus): ComponentStatus {
  if (health.health !== 'down') {
    const by = info.managed === 'ours' ? 'run by this app' : 'run outside this app'
    return { ...health, detail: `${health.detail}; ${by}` }
  }
  if (!info.local) return health
  if (!info.binary) return { health: 'down', detail: `${health.detail}; headroom is not installed` }
  if (info.unit === 'missing') return { health: 'down', detail: `${health.detail}; set it up to run it here` }
  return { health: 'down', detail: `${health.detail}; the headroom service is ${info.active ? 'starting' : 'stopped'}` }
}

export interface StatusSources {
  proxyInfo(): Promise<ProxyInfo>
  proxy(info: ProxyInfo): Promise<ComponentStatus>
  compressorInfo(): Promise<CompressorInfo>
  compressor(info: CompressorInfo): Promise<ComponentStatus>
  stats(): Promise<CompressorStats>
  clients(): Promise<ClientInfo[]>
}

const unknown: ComponentStatus = { health: 'unknown', detail: 'not checked yet' }

/** Polls every component and emits 'change' with the combined status. */
export class StatusMonitor extends EventEmitter {
  private status: AppStatus = {
    overall: 'unknown',
    proxy: unknown,
    proxyInfo: null,
    compressor: unknown,
    compressorInfo: null,
    clients: unknown,
    clientList: [],
    stats: null,
    checkedAt: null
  }
  private timer: NodeJS.Timeout | null = null

  constructor(private readonly sources: StatusSources) {
    super()
  }

  get current(): AppStatus {
    return this.status
  }

  /** onStep reports each component as it is checked, for a manual check the user watches. */
  async refresh(onStep?: (progress: CheckProgress) => void): Promise<AppStatus> {
    const step = onStep ?? (() => {})
    step({ step: 'proxy', state: 'running' })
    step({ step: 'compressor', state: 'running' })
    const checked = (name: 'proxy' | 'compressor', status: ComponentStatus): ComponentStatus => {
      step({ step: name, state: 'done', health: status.health, detail: status.detail })
      return status
    }
    const [[proxyInfo, proxy], [compressorInfo, compressor], clientList] = await Promise.all([
      this.sources.proxyInfo().then(async (info) => [info, checked('proxy', await this.sources.proxy(info))] as const),
      this.sources.compressorInfo().then(async (info) => [info, checked('compressor', await this.sources.compressor(info))] as const),
      this.sources.clients()
    ])
    let stats = this.status.stats // keep the last numbers if headroom blips
    if (compressor.health === 'ok') {
      step({ step: 'stats', state: 'running' })
      try {
        stats = await this.sources.stats()
        step({ step: 'stats', state: 'done', health: 'ok', detail: `${stats.recent.length} recent requests` })
      } catch {
        // stats are optional; health already says headroom answers
        step({ step: 'stats', state: 'done', health: 'degraded', detail: 'headroom answered, but its statistics did not load' })
      }
    } else {
      step({ step: 'stats', state: 'skipped', detail: 'headroom is not answering' })
    }
    const clients = clientsStatus(clientList)
    this.status = {
      overall: overallHealth([proxy.health, compressor.health, clients.health]),
      proxy,
      proxyInfo,
      compressor,
      compressorInfo,
      clients,
      clientList,
      stats,
      checkedAt: new Date().toISOString()
    }
    this.emit('change', this.status)
    return this.status
  }

  /** Restarts polling with a new interval, e.g. faster while the window is visible. */
  start(intervalMs: number): void {
    this.stop()
    void this.refresh()
    this.timer = setInterval(() => void this.refresh(), intervalMs)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}
