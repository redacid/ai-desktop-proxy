import { EventEmitter } from 'node:events'
import { existsSync, promises as fs } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import {
  IPC,
  type ActionResult,
  type ApiAction,
  type ApiSettings,
  type WhisperDevice,
  type ApiState,
  type AppStatus,
  type CheckProgress,
  type ClientInfo,
  type CompressorAction,
  type AgentLogState,
  type ApiRequestEntry,
  type ProxyAction,
  type ProxyEngine,
  type ProxyInfo,
  type RequestSummary,
  type SubscriptionId,
  type ToolAction,
  type ToolActionResult,
  type RulesSettings,
  type ToolId,
  type ToolInfo,
  type UserSettings
} from '@shared/ipc'
import type { ClientAdapter } from './clients/types'
import { ClientManager } from './clients/manager'
import { HeadroomBackend } from './compressors/headroom'
import { HEADROOM_PACKAGE, HEADROOM_PYTHON, HEADROOM_UNIT, HeadroomService, localEndpoint } from './compressors/headroom-service'
import { headroomArgs, headroomEnv, normalizeHeadroomOptions, validateHeadroomOptions } from './compressors/headroom-options'
import { SharedRules } from './integrations/rules'
import { approveToolAction, ToolManager } from './integrations/tools'
import { run as defaultRun, runStreaming, type Runner } from './proxy/exec'
import { BuiltinProxy } from './proxy/builtin'
import { caFileIn } from './proxy/ca'
import { AgentLog } from './proxy/tap'
import { defaultUnitFile, ProxyManager } from './proxy/manager'
import { findUv, portOwner, PortTakenError, userUnitFile, which } from './proxy/tools'
import { buildProxyEnv, isPortListening } from './proxy-env'
import { LEGACY_HEADROOM_UNIT, LEGACY_PROXY_UNIT } from './rename'
import { normalizeUrl, validateSettings } from './settings'
import { apiClients, clientsStatus, compressorStatus, proxyStatus, StatusMonitor } from './status'
import { AppStore, type Settings } from './store'
import type { VaultConfig } from './subscriptions/vault'
import { localVaultUrl, VaultAgents } from './subscriptions/vault-agents'
import { VaultManager, type SecretBox } from './subscriptions/vault-manager'
import { SubscriptionApi, validateApiSettings, type ApiExposure } from './subscriptions/api'
import { ACP_PACKAGES, JetbrainsAgents } from './subscriptions/jetbrains'
import { SUBSCRIPTIONS } from './subscriptions/cli'
import { Subscriptions } from './subscriptions/logins'
import { Piper, piperDownloadArgs, PIPER_PACKAGE } from './subscriptions/piper'
import { Whisper, whisperArgs, WHISPER_AV, WHISPER_CUDA, WHISPER_PACKAGE, WHISPER_SCRIPT } from './subscriptions/whisper'

const UV_GUIDE = 'https://docs.astral.sh/uv/getting-started/installation/'

/** What the shell around the core (Electron window and tray, or the headless web server) provides. */
export interface CoreUi {
  /** Asks the user; resolves true only on the OK button. Installs never run without it. */
  confirm(message: string, detail: string, ok: string): Promise<boolean>
  openExternal(url: string): void
  /** A service action started or ended. */
  setBusy(busy: boolean): void
  /** True while something outside the core (an app update) must not be interrupted. */
  blocked(): boolean
}

export interface CoreOptions {
  userData: string
  home: string
  version: string
  /** A file shipped under resources/. */
  resource: (...parts: string[]) => string
  adapters: ClientAdapter[]
  /** Optional tool integrations (RTK, plugins, …); a list names the only ones offered. */
  tools: boolean | ToolId[]
  /** The agents' vault from the container's environment; the API tab then only shows it. */
  vault?: VaultConfig | null
  /** Encrypts the agents' vault secrets with the system keyring (desktop). */
  secrets?: SecretBox
  /** Runs commands; the headless build answers systemctl/journalctl from its supervisor. */
  runner?: Runner
  autostart?: { isEnabled(): Promise<boolean>; set(on: boolean): Promise<void> }
  exposure?: ApiExposure
  /** Show the subscription tools the local API runs as the clients (the server build, which routes no client configs). */
  apiClients?: boolean
  /** Settings for a first start (no state.json yet), e.g. the container's API on by default. */
  initial?: (defaults: Settings) => Partial<Omit<Settings, 'clients'>>
}

/** Called with one argument per call; `ctx.progress` reports the steps of a status check to whoever asked. */
export type Handler = (ctx: { progress: (p: CheckProgress) => void }, ...args: never[]) => unknown

type ApiResult = { ok: boolean; error?: string; state: ApiState }

/**
 * Everything the app does apart from its window: services, clients, the local API and the actions behind the
 * IPC channels. Events: `status` (AppStatus), `tools` (ToolInfo[]), `api` (ApiState), `log` (install output line).
 */
export class Core extends EventEmitter {
  readonly store: AppStore
  /** mitmdump as a service, and the proxy inside the app; `store.settings.proxyEngine` says which one is used. */
  private readonly mitmproxy: ProxyManager
  private readonly builtin: BuiltinProxy
  private readonly agentLog = new AgentLog()
  readonly headroomService: HeadroomService
  readonly clients: ClientManager
  /** The clients are the API's tools (server build). */
  private readonly serverClients: boolean
  readonly subscriptions: Subscriptions
  readonly subscriptionApi: SubscriptionApi
  readonly monitor: StatusMonitor
  private readonly vault: VaultManager
  readonly tools: ToolManager | null
  private readonly rules: SharedRules
  private busy = false
  private wasListening: boolean | null = null
  private portsSeen: string | null = null
  private apiPush: NodeJS.Timeout | null = null

  constructor(private readonly opts: CoreOptions, private readonly ui: CoreUi) {
    super()
    const runner = opts.runner ?? defaultRun
    this.store = new AppStore(join(opts.userData, 'state.json'))
    this.piper = new Piper(join(opts.userData, 'piper'), findUv, () => which('ffmpeg'))
    const store = this.store
    this.headroomService = new HeadroomService(() => store.settings, () => this.headroom().answering(), userUnitFile(HEADROOM_UNIT), runner,
      userUnitFile(LEGACY_HEADROOM_UNIT))
    this.rules = new SharedRules({
      claudeDir: process.env.CLAUDE_CONFIG_DIR || join(opts.home, '.claude'),
      codexHome: process.env.CODEX_HOME || join(opts.home, '.codex'),
      prefs: () => store.settings.rules, save: (rules) => store.update({ rules })
    })
    this.tools = opts.tools
      ? new ToolManager({
        root: opts.userData, home: opts.home, ids: opts.tools === true ? undefined : opts.tools,
        claudeConfig: join(process.env.CLAUDE_CONFIG_DIR || opts.home, '.claude.json'), configHome: process.env.XDG_CONFIG_HOME || undefined, codexHome: process.env.CODEX_HOME || undefined,
        headroomInfo: () => this.headroomService.info(), setupHeadroom: () => this.headroomService.setup(),
        headroomUrl: () => store.settings.headroomUrl
      })
      : null
    this.builtin = new BuiltinProxy({ settings: () => store.settings, caFile: caFileIn(opts.userData), runner, agents: this.agentLog })
    this.mitmproxy = new ProxyManager(() => store.settings, {
      unitFile: defaultUnitFile(),
      addonSource: opts.resource('mitmproxy', 'cdp_addon.py'),
      addonTarget: join(opts.userData, 'cdp_addon.py'),
      legacyUnitFile: userUnitFile(LEGACY_PROXY_UNIT)
    }, runner)
    this.clients = new ClientManager(opts.adapters, store, undefined, undefined, undefined, (port) => this.ownsPort(port))
    this.subscriptions = new Subscriptions({ root: join(opts.userData, 'subscriptions'), home: opts.home })
    this.vault = new VaultManager({
      root: opts.userData,
      environment: opts.vault ?? null,
      secrets: opts.secrets,
      agents: new VaultAgents({
        root: opts.userData, run: defaultRun, find: (name) => which(name, [join(opts.home, '.local/bin')]),
        claudeConfig: join(process.env.CLAUDE_CONFIG_DIR || opts.home, '.claude.json'),
        codexHome: process.env.CODEX_HOME || join(opts.home, '.codex')
      }),
      prefs: () => store.settings.api.vault,
      save: (vault) => store.update({ api: { ...store.settings.api, vault } }),
      confirm: (message, detail, ok) => this.ui.confirm(message, detail, ok),
      log: this.installLog,
      onChange: () => this.subscriptionApi.emit('change')
    })
    this.subscriptionApi = new SubscriptionApi({
      mcpServers: async (id) => id === 'gemini' ? [] : await this.tools?.apiServers(id, store.settings.api.memory) ?? [],
      rules: (id, codexHome) => this.rules.forApi(id, codexHome),
      vault: this.vault,
      prefs: () => store.settings.api,
      save: (api) => store.update({ api }),
      subscriptions: this.subscriptions,
      version: opts.version,
      exposure: opts.exposure,
      // A desktop's IDE: the server build has no JetBrains IDE next to it.
      jetbrains: opts.exposure ? undefined : new JetbrainsAgents({ home: opts.home, root: join(opts.userData, 'jetbrains') }),
      whisper: new Whisper(findUv),
      piper: this.piper,
      hardware: () => this.hardware(),
      // Through our proxy only while our service holds the port the tool would use (and, for the HTTPS proxy, its CA
      // exists): otherwise the request goes direct, as it would with the proxy off.
      route: async (id) => {
        const { proxyPort, codexPort } = store.settings
        return (await this.routed(id)) ? buildProxyEnv(proxyPort, store.caFile, codexPort) : null
      },
      portOwner: async (port) => {
        const owner = await portOwner(port, runner)
        return owner ? `${owner.name} (pid ${owner.pid})` : null
      }
    })
    const clients = this.clients
    this.monitor = new StatusMonitor({
      proxyInfo: () => this.proxyInfo(),
      proxy: async (info) => {
        // When the proxy comes or goes, re-check clients now instead of on their timer.
        // Coming up (even when started outside the app) also ends a hold from Stop.
        // So does a change of the Codex listener or of who holds the ports, so Codex is pulled at once.
        const ports = `${info.listening}/${info.codexListening}/${info.ours}`
        if (this.wasListening !== null && this.wasListening !== info.listening) {
          void (info.listening ? clients.resume() : clients.checkNow())
        } else if (this.portsSeen !== null && this.portsSeen !== ports) {
          void clients.checkNow()
        }
        this.wasListening = info.listening
        this.portsSeen = ports
        return proxyStatus(info)
      },
      compressorInfo: () => this.headroomService.info(),
      compressor: async (info) => compressorStatus(info, await this.headroom().health()),
      stats: () => this.headroom().stats(),
      clients: async () => opts.apiClients ? this.apiClientList() : clients.list
    })
    this.serverClients = !!opts.apiClients
  }

  /** Whether the API sends a tool's requests through our proxy: only while our service holds the port it would use. */
  private async routed(id: SubscriptionId): Promise<boolean> {
    const { proxyPort, codexPort } = this.store.settings
    return id === 'codex' ? this.ownsPort(codexPort) : existsSync(this.store.caFile) && (await this.ownsPort(proxyPort))
  }

  private get usesBuiltin(): boolean {
    return this.store.settings.proxyEngine === 'builtin'
  }

  private async ownsPort(port: number): Promise<boolean> {
    return this.usesBuiltin ? this.builtin.ownsPort(port) : this.mitmproxy.ownsPort(port)
  }

  /** Brings the proxy in use up with the current settings. */
  private startProxy(): Promise<void> {
    return this.usesBuiltin ? this.builtin.start() : this.mitmproxy.setup()
  }

  private proxyInfo(): Promise<ProxyInfo> {
    return this.usesBuiltin ? this.builtin.info() : this.mitmproxy.info()
  }

  /** Connections agents hold to the built-in proxy, which quitting the app would cut. */
  get openConnections(): number {
    return this.builtin.connections
  }

  private async apiClientList(): Promise<ClientInfo[]> {
    const { subscriptions } = await this.subscriptionApi.state()
    const routed = Object.fromEntries(await Promise.all(subscriptions.map(async (s) => [s.id, await this.routed(s.id)] as const)))
    return apiClients(subscriptions, routed, new Date().toISOString())
  }

  private headroom(): HeadroomBackend {
    return new HeadroomBackend(this.store.settings.headroomUrl)
  }

  get isBusy(): boolean {
    return this.busy
  }

  private installLog = (line: string): void => void this.emit('log', line)

  /** Loads settings and starts the API, the checks and (when enabled) the tool integrations. */
  async start(pollMs: number): Promise<void> {
    const fresh = !existsSync(join(this.opts.userData, 'state.json'))
    await this.store.load()
    if (fresh && this.opts.initial) await this.store.update(this.opts.initial(this.store.settings))
    this.monitor.on('change', (status: AppStatus) => this.emit('status', status))
    // A config change found by the watcher shows up without waiting for the next poll.
    this.clients.on('change', () => void this.monitor.refresh())
    this.tools?.on('change', (items: ToolInfo[]) => this.emit('tools', items))
    this.subscriptionApi.on('change', () => {
      // Login output arrives in bursts: one update per burst is enough for the tab.
      if (this.apiPush) return
      this.apiPush = setTimeout(() => {
        this.apiPush = null
        void this.subscriptionApi.state().then((state) => this.emit('api', state))
      }, 200)
    })
    void this.vault.start().catch((err) => console.error("Opening the agents' vault failed:", err))
    void this.subscriptionApi.apply().catch((err) => console.error('Starting the API failed:', err))
    this.agentLog.log.enabled = this.store.settings.logAgents
    // Before the clients: their checks put the proxy's settings back only while it serves.
    if (this.usesBuiltin && this.store.settings.builtinOn) {
      await this.builtin.start().catch((err) => console.error('Starting the built-in proxy failed:', err))
    }
    this.clients.start()
    this.monitor.start(pollMs)
    void this.tools?.start().catch((err) => console.error('Tool checks failed:', err))
  }

  /** Before the built-in proxy goes: takes the clients off it. Returns those that could not be. */
  async releaseClients(): Promise<string[]> {
    return this.builtin.running ? this.clients.suspendAll() : []
  }

  /** Puts the clients back when quitting was called off. */
  async keepClients(): Promise<void> {
    await this.clients.resume()
  }

  /**
   * Ends everything that runs inside the app. The built-in proxy goes with it, so the clients come off it first;
   * they stay enabled and get it back on the next start. Requests being answered have `graceMs` to finish.
   */
  async stop(graceMs = 0): Promise<void> {
    await this.releaseClients()
    this.clients.stop()
    this.monitor.stop()
    this.tools?.stop()
    await this.builtin.stop(graceMs)
    await this.subscriptionApi.stop()
  }

  async setClientEnabled(id: string, enabled: boolean): Promise<ActionResult> {
    const error = await this.clients.setEnabled(id, enabled)
    const status = await this.monitor.refresh()
    return error ? { ok: false, error, status } : { ok: true, status }
  }

  /** Null when uv is there; otherwise offers the install guide and returns an error. */
  private async requireUv(what: string): Promise<string | null> {
    if (await findUv()) return null
    if (await this.ui.confirm(`uv is needed to install ${what}`, 'Install uv, then try again. Open the installation guide?', 'Open guide')) {
      this.ui.openExternal(UV_GUIDE)
    }
    return 'uv is not installed'
  }

  /**
   * Asks to stop the process that holds a service port (e.g. a mitmdump or headroom
   * started by hand), then waits for the port to free up.
   */
  private async offerToFreePort(err: PortTakenError): Promise<boolean> {
    const ok = await this.ui.confirm(
      `Port ${err.port} is held by ${err.owner.name} (pid ${err.owner.pid})`,
      `It is not the ${err.service} service, so the service cannot start. Stop that process and continue?`,
      'Stop it'
    )
    if (!ok) return false
    try {
      process.kill(err.owner.pid, 'SIGTERM')
    } catch (e) {
      throw new Error(`could not stop pid ${err.owner.pid}: ${(e as Error).message}`)
    }
    for (let i = 0; i < 20 && (await isPortListening(err.port)); i++) await new Promise((r) => setTimeout(r, 250))
    return true
  }

  /** Runs `step`; on a taken port, offers to free it and runs `retry` once. Returns an error, '' if cancelled, or null. */
  private async withPortCheck(step: () => Promise<string | null>, retry = step): Promise<string | null> {
    try {
      return await step()
    } catch (err) {
      if (!(err instanceof PortTakenError)) throw err
      if (!(await this.offerToFreePort(err))) return err.message
      return retry()
    }
  }

  /** Serialises service actions and turns their outcome into an ActionResult for the UI. */
  async exclusive(fn: () => Promise<string | null>): Promise<ActionResult> {
    if (this.busy || this.ui.blocked()) return { ok: false, error: 'another action is still running', status: this.monitor.current }
    this.busy = true
    this.ui.setBusy(true)
    try {
      const error = await fn()
      const status = await this.monitor.refresh()
      return error ? { ok: false, error, status } : { ok: error === null, status }
    } catch (err) {
      return { ok: false, error: (err as Error).message, status: await this.monitor.refresh() }
    } finally {
      this.busy = false
      this.ui.setBusy(false)
    }
  }

  /** Returns an error message, '' when the user cancelled, or null. */
  private async runProxyAction(action: ProxyAction): Promise<string | null> {
    if (this.usesBuiltin) return this.runBuiltinAction(action)
    const { store, mitmproxy: proxy, clients } = this
    switch (action) {
      case 'install': {
        const noUv = await this.requireUv('mitmproxy')
        if (noUv) return noUv
        const ok = await this.ui.confirm(
          'Install mitmproxy and start the proxy?',
          'Runs "uv tool install mitmproxy", then creates and starts the systemd user service ' +
            `ai-desktop-proxy.service on 127.0.0.1:${store.settings.proxyPort} (and :${store.settings.codexPort} for Codex). ` +
            'Only api.anthropic.com and api.openai.com are decrypted; the mitmproxy CA is trusted only by clients you turn on here.',
          'Install'
        )
        if (!ok) return ''
        await proxy.install(this.installLog)
        this.installLog('Setting up the service…')
        await proxy.setup()
        this.installLog('Proxy is running.')
        break
      }
      case 'setup':
      case 'restart': // setup rewrites the unit too, so a restart also applies changed settings
        if ((await proxy.info()).active) {
          const stuck = await this.takeClientsOff()
          if (stuck) return stuck
        }
        await proxy.setup()
        break
      case 'start':
        await proxy.start()
        break
      case 'stop':
      case 'remove': {
        const enabled = clients.list.filter((c) => c.enabled).map((c) => c.name)
        if (action === 'remove') {
          const ok = await this.ui.confirm(
            'Remove the proxy service?',
            'Stops and deletes ai-desktop-proxy.service. mitmproxy itself stays installed.' +
              (enabled.length ? ` Proxy settings are removed from ${enabled.join(', ')} first.` : ''),
            'Remove'
          )
          if (!ok) return ''
        }
        // Clients first, so none of them points at a proxy that is gone.
        const stuck = await this.takeClientsOff()
        if (stuck) return stuck
        await (action === 'stop' ? proxy.stop() : proxy.remove())
        break
      }
    }
    // Stop/remove keep clients held; everything else serves again, so restore them.
    await (action === 'stop' || action === 'remove' ? clients.checkNow() : clients.resume())
    return null
  }

  /** Takes the clients off the proxy, or puts them back and says why the ports must stay ours. */
  private async takeClientsOff(): Promise<string | null> {
    const stuck = await this.clients.suspendAll()
    if (!stuck.length) return null
    await this.clients.resume()
    return `the proxy keeps running: its settings could not be removed from ${stuck.join(', ')}. Check that config file and try again`
  }

  /** The built-in proxy has nothing to install or remove: it runs or it does not. */
  private async runBuiltinAction(action: ProxyAction): Promise<string | null> {
    const { store, builtin, clients } = this
    // A restart too: while the ports are free another process could take them and read what Codex sends.
    const stuck = builtin.running ? await this.takeClientsOff() : null
    if (stuck) return stuck
    if (action === 'stop' || action === 'remove') {
      await clients.suspendAll()
      await builtin.stop()
      await store.update({ builtinOn: false })
      await clients.checkNow()
      return null
    }
    await builtin.start()
    await store.update({ builtinOn: true })
    await clients.resume()
    return null
  }

  /**
   * Asks before the other proxy takes over the ports; names everything that will be stopped, deleted and started.
   */
  private async confirmSwitch(to: ProxyEngine, { proxyPort, codexPort }: UserSettings): Promise<boolean> {
    const old = await this.mitmproxy.info()
    const restart = ' Claude Code sessions open now have to be restarted, as each proxy has its own certificate.'
    return to === 'builtin'
      ? this.ui.confirm('Switch to the built-in proxy?',
        `${old.unit === 'missing' ? 'Starts' : 'Stops and deletes ai-desktop-proxy.service, then starts'} the proxy inside this app on 127.0.0.1:${proxyPort} ` +
          `and :${codexPort}. It works only while the app is open. mitmproxy itself stays installed.${restart}`, 'Switch')
      : this.ui.confirm('Switch to mitmproxy?',
        `Stops the proxy inside this app${old.mitmdump ? `, then creates and starts the systemd user service ai-desktop-proxy.service on 127.0.0.1:${proxyPort} and :${codexPort}` : '. mitmproxy is not installed: install it from Overview'}.${restart}`, 'Switch')
  }

  /** The old proxy away, the new one up. Taking the clients off and putting them back is the caller's part. */
  private async switchProxy(to: ProxyEngine): Promise<void> {
    const { store, builtin, mitmproxy } = this
    const old = await mitmproxy.info()
    if (to === 'builtin') {
      if (old.unit !== 'missing') await mitmproxy.remove()
      await store.update({ proxyEngine: to, builtinOn: true })
      await builtin.start()
    } else {
      await builtin.stop()
      await store.update({ proxyEngine: to, builtinOn: false })
      if (old.mitmdump) await mitmproxy.setup()
    }
  }

  proxyAction(action: ProxyAction): Promise<ActionResult> {
    return this.exclusive(() =>
      this.withPortCheck(
        () => this.runProxyAction(action),
        // An install already got this far; only the service step is left.
        () => this.runProxyAction(action === 'install' ? 'setup' : action)
      )
    )
  }

  /** headroom actions. Stopping it needs no client changes: the proxy falls back to the API. */
  private async runCompressorAction(action: CompressorAction): Promise<string | null> {
    const { headroomService } = this
    if ((await headroomService.info()).managed === 'external') return 'headroom is managed outside this app; nothing changed'
    const { headroomUrl } = this.store.settings
    const ep = localEndpoint(headroomUrl)
    switch (action) {
      case 'install': {
        const noUv = await this.requireUv('headroom')
        if (noUv) return noUv
        if (!ep) return `${headroomUrl} is not a local http URL; change it in Settings to run headroom here`
        const ok = await this.ui.confirm(
          'Install headroom and start it?',
          `Runs "uv tool install --python ${HEADROOM_PYTHON} ${HEADROOM_PACKAGE}" (a few hundred MB), then creates ` +
            `and starts the systemd user service ai-desktop-proxy-headroom.service on ${ep.host}:${ep.port}.`,
          'Install'
        )
        if (!ok) return ''
        await headroomService.install(this.installLog)
        this.installLog('Starting headroom (first start can take a minute)…')
        await headroomService.setup()
        this.installLog('headroom is running.')
        break
      }
      case 'setup':
      case 'restart':
        await headroomService.setup()
        break
      case 'start':
        await headroomService.start()
        break
      case 'stop':
        await headroomService.stop()
        break
      case 'remove': {
        const ok = await this.ui.confirm(
          'Remove the headroom service?',
          'Stops and deletes ai-desktop-proxy-headroom.service. headroom itself stays installed ' +
            '(uv tool uninstall headroom-ai removes it). The proxy sends requests straight to the API meanwhile.',
          'Remove'
        )
        if (!ok) return ''
        await headroomService.remove()
        break
      }
    }
    return null
  }

  compressorAction(action: CompressorAction): Promise<ActionResult> {
    return this.exclusive(() =>
      this.withPortCheck(
        () => this.runCompressorAction(action),
        () => this.runCompressorAction(action === 'install' ? 'setup' : action)
      )
    )
  }

  async toolAction(id: ToolId, action: ToolAction): Promise<ToolActionResult> {
    const tools = this.tools
    if (!tools) return { ok: false, error: 'tool integrations are not available here', tools: [] }
    const verb = action.startsWith('disconnect-') ? 'Disconnect' : action.startsWith('connect-') ? 'Connect'
      : action === 'dashboard-start' ? 'Start the dashboard of' : action === 'dashboard-stop' ? 'Stop the dashboard of'
      : action === 'remove' || action === 'uninstall' ? 'Remove' : action === 'stop' ? 'Stop' : action === 'start' ? 'Start'
      : action === 'update' ? 'Update' : 'Install'
    const result = await this.exclusive(async () => {
      const approved = await approveToolAction(tools, id, action, (plan) => this.ui.confirm(
        `${verb} ${tools.current.find((t) => t.id === id)?.name ?? id}?`,
        plan.detail,
        action.startsWith('dashboard-') ? verb.split(' ')[0] : verb
      ), this.installLog)
      if (!approved) return ''
      return null
    })
    return { ok: result.ok, error: result.error, tools: tools.current }
  }

  async saveApi(input: ApiSettings): Promise<ApiResult> {
    const { proxyPort, codexPort, headroomUrl } = this.store.settings
    const headroomPort = Number(new URL(headroomUrl).port || 80)
    const invalid = validateApiSettings(input, [
      { port: proxyPort, what: 'the proxy' }, { port: codexPort, what: 'the Codex listener' }, { port: headroomPort, what: 'headroom' }
    ])
    if (invalid) return { ok: false, error: invalid, state: await this.subscriptionApi.state() }
    if (input.jetbrains && !this.store.settings.api.jetbrains) {
      const ok = await this.ui.confirm('Add the JetBrains agents?',
        `Adds two agents to ~/.jetbrains/acp.json (AI Assistant) and, when JetBrains AIR is installed, to ~/.config/JetBrains/Air/acp.json. The first time you pick one, the IDE runs:\n`
        + Object.values(ACP_PACKAGES).map((p) => `npx --yes ${p}`).join('\n')
        + '\n\nClaude Agent gets the API key in those files; remove the agents here to take it out again.', 'Add agents')
      if (!ok) return { ok: true, state: await this.subscriptionApi.state() }
    }
    const was = this.store.settings.api.transcription
    const { transcription } = input
    if (transcription.enabled && transcription.engine === 'whisper'
      && (!was.enabled || was.engine !== 'whisper' || was.model !== transcription.model || was.device !== transcription.device)) {
      const error = await this.prepareWhisper(transcription.model, transcription.device)
      if (error !== null) return error ? { ok: false, error, state: await this.subscriptionApi.state() } : { ok: true, state: await this.subscriptionApi.state() }
    }
    if (transcription.enabled && transcription.engine === 'whisper' && transcription.voice && !(await this.piper.has(transcription.voice))) {
      const error = await this.preparePiper(transcription.voice)
      if (error !== null) return error ? { ok: false, error, state: await this.subscriptionApi.state() } : { ok: true, state: await this.subscriptionApi.state() }
    }
    await this.subscriptionApi.save(input)
    const state = await this.subscriptionApi.state()
    return state.error ? { ok: false, error: state.error, state } : { ok: true, state }
  }

  /** Local text-to-speech; voices live in the app's own folder. */
  private readonly piper: Piper

  /** Downloads Piper and a voice before it is used, after a confirmation that names the command. */
  private async preparePiper(voice: string): Promise<string | null> {
    const missing = await this.requireUv('Piper')
    if (missing) return missing
    const uv = (await findUv())!
    const args = piperDownloadArgs(this.piper.folder, voice)
    const ok = await this.ui.confirm('Download the Piper voice?',
      `Downloads ${PIPER_PACKAGE} (Python, run by uv) and the voice "${voice}" (20 to 120 MB, from huggingface.co/rhasspy/piper-voices) `
      + `into ${this.piper.folder}, then answers POST /v1/audio/speech with it on this computer. Runs:\n${uv} ${args.join(' ')}`
      + `${(await which('ffmpeg')) ? '' : '\n\nffmpeg is not installed: until it is, only response_format "wav" works (clients usually ask for mp3).'}`,
      'Download')
    if (!ok) return ''
    await fs.mkdir(this.piper.folder, { recursive: true })
    this.installLog(`$ ${uv} ${args.join(' ')}`)
    const code = await runStreaming(uv, args, this.installLog)
    if (code !== 0) return `Downloading the Piper voice failed (exit code ${code}); see the install log`
    return (await this.piper.has(voice)) ? null : `Piper finished, but ${voice}.onnx is not in ${this.piper.folder}; see the install log`
  }

  private gpu: Promise<string | null> | null = null

  /** Logical CPUs and the first NVIDIA GPU's name (nvidia-smi, asked once), for Whisper's settings. */
  async hardware(): Promise<{ cpus: number; gpu: string | null }> {
    this.gpu ??= which('nvidia-smi').then(async (smi) => {
      if (!smi) return null
      const r = await defaultRun(smi, ['--query-gpu=name', '--format=csv,noheader'])
      return r.code === 0 ? r.stdout.trim().split('\n')[0]?.trim() || null : null
    })
    return { cpus: availableParallelism(), gpu: await this.gpu }
  }

  /**
   * Downloads faster-whisper and the chosen model before audio transcription is turned on, after a confirmation
   * that names the command. Null when ready, '' when declined, otherwise the error.
   */
  private async prepareWhisper(model: string, device: WhisperDevice): Promise<string | null> {
    if (device === 'cuda' && !(await this.hardware()).gpu) return 'No NVIDIA GPU found (nvidia-smi does not answer); Whisper can use only an NVIDIA GPU, through CUDA'
    const missing = await this.requireUv('the local Whisper')
    if (missing) return missing
    const uv = (await findUv())!
    const args = whisperArgs(device, ['fetch', model, device])
    const command = `${uv} ${args.slice(0, args.indexOf('-c')).join(' ')} -c <script> fetch ${model} ${device}`
    const cuda = device === 'cuda' ? `, the CUDA 12 libraries ${WHISPER_CUDA.join(' and ')} (about 1 GB)` : ''
    const ok = await this.ui.confirm('Turn on audio transcription?',
      `Downloads ${WHISPER_PACKAGE} with ${WHISPER_AV}${cuda} (Python, run by uv) and the Whisper model "${model}" into ~/.cache, then answers `
      + `POST /v1/audio/transcriptions on this computer. Runs:\n${command}\n\nwith this script (the same one transcribes each request):\n${WHISPER_SCRIPT.trim()}`,
      'Download and turn on')
    if (!ok) return ''
    this.installLog(`$ ${command}`)
    const code = await runStreaming(uv, args, this.installLog)
    return code === 0 ? null : `Downloading Whisper failed (exit code ${code}); see the install log`
  }

  /** Installs a subscription tool with npm into ~/.local, after a confirmation that names the command. */
  private async installSubscriptionTool(id: keyof typeof SUBSCRIPTIONS): Promise<string | null> {
    if (await this.subscriptions.program(id)) return null
    const local = join(this.opts.home, '.local')
    const npm = await which('npm', [join(local, 'bin')])
    if (!npm) return 'npm is not installed; install Node.js first'
    const args = ['install', '--global', '--prefix', local, SUBSCRIPTIONS[id].npmPackage]
    const ok = await this.ui.confirm(`Install ${SUBSCRIPTIONS[id].name}?`,
      `Runs:\n${npm} ${args.join(' ')}\n\nThe program goes to ~/.local/bin. Log in to it afterwards on the API tab.`, 'Install')
    if (!ok) return ''
    this.installLog(`$ ${npm} ${args.join(' ')}`)
    const code = await runStreaming(npm, args, this.installLog)
    this.subscriptionApi.invalidate()
    return code === 0 ? null : `npm exited with code ${code}; see the install log`
  }

  async apiAction(a: ApiAction): Promise<ApiResult> {
    const { subscriptions, subscriptionApi } = this
    let error: string | null = null
    try {
      if (a.action === 'regenerate-key') {
        const ok = await this.ui.confirm('Make a new API key?', 'Programs using the current key stop working until they get the new one.', 'Make new key')
        if (ok) await subscriptionApi.regenerateKey()
      } else if (a.action === 'login') await subscriptions.login(a.provider)
      else if (a.action === 'send-code') subscriptions.sendCode(a.provider, a.code)
      else if (a.action === 'cancel-login') subscriptions.cancel(a.provider)
      else if (a.action === 'logout') {
        const ok = await this.ui.confirm(`Log ${SUBSCRIPTIONS[a.provider].name} out of the app's login?`,
          'Only the login the app keeps is removed; your own login of the tool stays.', 'Log out')
        if (ok) { await subscriptions.logout(a.provider); subscriptionApi.invalidate() }
      } else if (a.action === 'install') {
        const result = await this.exclusive(() => this.installSubscriptionTool(a.provider))
        error = result.ok || result.error === undefined ? null : result.error
      } else if (a.action === 'vault-save') {
        const { url, clientId, clientSecret, password } = a
        const result = await this.exclusive(() => this.vault.save({ url, clientId, clientSecret, password }))
        error = result.ok || result.error === undefined ? null : result.error
      } else if (a.action === 'vault-on' || a.action === 'vault-off') await this.vault.setEnabled(a.action === 'vault-on')
      else if (a.action === 'vault-write') await this.vault.setWrite(a.on, a.autoApprove)
      else if (a.action === 'vault-api') await this.vault.setApiRequests(a.on)
      else if (a.action === 'vault-check') await this.vault.current?.check()
      else if (a.action === 'vault-remove') await this.vault.remove()
      else if (a.action === 'vault-connect') {
        const { vault } = await subscriptionApi.state()
        if (!vault.key) throw new Error('set the vault up first')
        await this.vault.agents?.connect(a.agent, localVaultUrl(this.store.settings.api.port), vault.key)
      } else if (a.action === 'vault-disconnect') await this.vault.agents?.disconnect(a.agent)
    } catch (err) {
      error = (err as Error).message
    }
    const state = await subscriptionApi.state()
    return error ? { ok: false, error, state } : { ok: true, state }
  }

  async getSettings(): Promise<UserSettings> {
    const { proxyEngine, proxyPort, codexPort, headroomUrl, headroom, autoRepair, checkIntervalSec } = this.store.settings
    return { proxyEngine, proxyPort, codexPort, headroomUrl, headroom, autoRepair, checkIntervalSec, autostart: (await this.opts.autostart?.isEnabled()) ?? false }
  }

  /**
   * Saves settings and carries them through: services we run move to the new
   * port/URL, then clients are re-pointed at the proxy's new address.
   */
  saveSettings(input: UserSettings): Promise<ActionResult> {
    const { store, headroomService, clients } = this
    return this.exclusive(async () => {
      const next = { ...input, headroomUrl: normalizeUrl(input.headroomUrl), headroom: normalizeHeadroomOptions(input.headroom) }
      const invalid = validateSettings(next) ?? validateHeadroomOptions(next.headroom)
      if (invalid) return invalid
      const switching = store.settings.proxyEngine !== next.proxyEngine
      if (switching && !(await this.confirmSwitch(next.proxyEngine, next))) return ''

      const before = { ...store.settings }
      const [proxyInfo, headroomInfo] = await Promise.all([this.proxyInfo(), headroomService.info()])
      const urlChanged = before.headroomUrl !== next.headroomUrl
      const portsChanged = before.proxyPort !== next.proxyPort || before.codexPort !== next.codexPort
      const inUse = this.usesBuiltin ? before.builtinOn : proxyInfo.unit !== 'missing'
      // The built-in proxy reads the headroom URL anew for each request; mitmdump has to restart.
      const restarts = !switching && inUse && (portsChanged || (urlChanged && !this.usesBuiltin))
      // No client may point at a port the proxy is leaving. Before saving, while the old ports still count.
      const stuck = switching || restarts ? await this.takeClientsOff() : null
      if (stuck) return `nothing was saved: ${stuck}`
      await store.update({
        proxyPort: next.proxyPort,
        codexPort: next.codexPort,
        headroomUrl: next.headroomUrl,
        headroom: next.headroom,
        autoRepair: next.autoRepair,
        checkIntervalSec: next.checkIntervalSec
      })
      await this.opts.autostart?.set(next.autostart)

      const unitArgs = (o: typeof next.headroom): string => JSON.stringify([headroomArgs(o), headroomEnv(o)])
      const headroomArgsChanged = urlChanged || unitArgs(before.headroom) !== unitArgs(next.headroom)
      if (headroomArgsChanged && headroomInfo.unit !== 'missing') {
        if (localEndpoint(next.headroomUrl)) {
          const err = await this.withPortCheck(async () => (await headroomService.setup(), null))
          if (err) {
            await clients.resume()
            return `settings saved, but headroom did not move: ${err}`
          }
        } else {
          await headroomService.stop() // the URL now points elsewhere; our service is not used
        }
      }
      if (switching) {
        const err = await this.withPortCheck(async () => (await this.switchProxy(next.proxyEngine), null), async () => (await this.startProxy(), null))
        if (before.checkIntervalSec !== next.checkIntervalSec) clients.start()
        await clients.resume()
        return err && `settings saved, but the proxy did not start: ${err}`
      }
      if (restarts) {
        const err = await this.withPortCheck(async () => (await this.startProxy(), null))
        if (err) return `settings saved, but the proxy did not restart: ${err}`
      }
      if (before.checkIntervalSec !== next.checkIntervalSec) clients.start()
      await clients.resume() // re-points enabled clients at the new proxy address
      return null
    })
  }

  /** The API's and the agents' logs together, newest first. */
  private requests(): ApiRequestEntry[] {
    return [...this.subscriptionApi.server.log.list(), ...this.agentLog.log.list()].sort((a, b) => b.at.localeCompare(a.at))
  }

  private async setAgentLog(on?: boolean): Promise<AgentLogState> {
    if (typeof on === 'boolean') {
      await this.store.update({ logAgents: on })
      this.agentLog.log.enabled = on
    }
    return { on: this.agentLog.log.enabled, available: this.usesBuiltin }
  }

  /** The request/response channels of `src/shared/ipc.ts` (app updates aside), for ipcMain or the web server. */
  handlers(): Record<string, Handler> {
    const h: Record<string, (ctx: { progress: (p: CheckProgress) => void }, ...args: any[]) => unknown> = {
      [IPC.getStatus]: () => this.monitor.current,
      [IPC.refreshStatus]: async ({ progress }) => {
        progress({ step: 'clients', state: 'running' })
        const summary = clientsStatus(this.serverClients ? await this.apiClientList() : await this.clients.checkNow())
        progress({ step: 'clients', state: 'done', health: summary.health, detail: summary.detail })
        return this.monitor.refresh(progress)
      },
      [IPC.setClientEnabled]: (_c, id: string, enabled: boolean) => this.setClientEnabled(id, enabled),
      [IPC.proxyAction]: (_c, action: ProxyAction) => this.proxyAction(action),
      [IPC.proxyLogs]: () => (this.usesBuiltin ? this.builtin.logs(80) : this.mitmproxy.logs(80)),
      [IPC.compressorAction]: (_c, action: CompressorAction) => this.compressorAction(action),
      [IPC.compressorLogs]: () => this.headroomService.logs(80),
      [IPC.requestDetail]: (_c, id: string) => this.headroom().detail(id),
      [IPC.getSettings]: () => this.getSettings(),
      [IPC.saveSettings]: (_c, s: UserSettings) => this.saveSettings(s),
      [IPC.getTools]: () => this.tools?.current ?? [],
      [IPC.checkTools]: () => this.tools?.refresh(true) ?? [],
      [IPC.getRules]: () => this.rules.state(),
      [IPC.saveRules]: (_c, r: RulesSettings) => this.rules.save(r),
      [IPC.toolAction]: (_c, id: ToolId, action: ToolAction) => this.toolAction(id, action),
      [IPC.getApi]: () => this.subscriptionApi.state(true),
      [IPC.saveApi]: (_c, s: ApiSettings) => this.saveApi(s),
      [IPC.apiAction]: (_c, a: ApiAction) => this.apiAction(a),
      [IPC.apiRequests]: (): RequestSummary[] => this.requests().map(({ request: _q, response: _r, ...rest }) => rest),
      [IPC.requestBodies]: (_c, id: string) => {
        const e = this.requests().find((r) => r.id === id)
        return e ? { request: e.request, response: e.response } : null
      },
      [IPC.agentLog]: (_c, on?: boolean) => this.setAgentLog(on)
    }
    return h as Record<string, Handler>
  }
}
