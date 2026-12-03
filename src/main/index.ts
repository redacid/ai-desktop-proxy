import { noNewPrivs, relaunchAfterExit } from './relaunch'
import { AppUpdates } from './updates'
import { autoUpdater } from 'electron-updater'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { app, BrowserWindow, dialog, ipcMain, Notification, shell } from 'electron'
import {
  IPC,
  type ActionResult,
  type CheckProgress,
  type CompressorAction,
  type ProxyAction,
  type UserSettings,
  type ToolId,
  type ToolAction,
  type ToolActionResult,
  type ApiAction,
  type ApiSettings
} from '@shared/ipc'
import { Autostart } from './autostart'
import { ClaudeCodeAdapter } from './clients/claude-code'
import { CodexAdapter } from './clients/codex'
import { ClientManager } from './clients/manager'
import { HeadroomBackend } from './compressors/headroom'
import { HEADROOM_PACKAGE, HEADROOM_PYTHON, HEADROOM_UNIT, HeadroomService, localEndpoint } from './compressors/headroom-service'
import { headroomArgs, headroomEnv, normalizeHeadroomOptions, validateHeadroomOptions } from './compressors/headroom-options'
import { resourcePath } from './paths'
import { defaultUnitFile, ProxyManager } from './proxy/manager'
import { findUv, portOwner, PortTakenError, userUnitFile, which } from './proxy/tools'
import { run, runStreaming } from './proxy/exec'
import { SubscriptionApi, validateApiSettings } from './subscriptions/api'
import { SUBSCRIPTIONS } from './subscriptions/cli'
import { Subscriptions } from './subscriptions/logins'
import { buildProxyEnv, isPortListening } from './proxy-env'
import { normalizeUrl, validateSettings } from './settings'
import { clientsStatus, compressorStatus, proxyStatus, StatusMonitor } from './status'
import { LEGACY_AUTOSTART, LEGACY_HEADROOM_UNIT, LEGACY_PROXY_UNIT, LEGACY_SLUG, migrateUserData } from './rename'
import { AppStore } from './store'
import { AppTray } from './tray'
import { createMainWindow } from './window'
import { approveToolAction, ToolManager } from './integrations/tools'

const FAST_POLL_MS = 5_000 // window visible
const SLOW_POLL_MS = 30_000 // window hidden in the tray
const UV_GUIDE = 'https://docs.astral.sh/uv/getting-started/installation/'

let win: BrowserWindow | null = null
let tray: AppTray | null = null
let quitting = false
let busy = false // one service action at a time
let wasListening: boolean | null = null
let portsSeen: string | null = null

// One userData dir for dev and packaged builds (Electron would derive it from productName there).
app.setPath('userData', join(app.getPath('appData'), 'ai-desktop-proxy'))
let appUpdates: AppUpdates | null = null
const store = new AppStore(join(app.getPath('userData'), 'state.json'))
const headroom = (): HeadroomBackend => new HeadroomBackend(store.settings.headroomUrl)
const headroomService = new HeadroomService(() => store.settings, () => headroom().answering(), userUnitFile(HEADROOM_UNIT), undefined,
  userUnitFile(LEGACY_HEADROOM_UNIT))
const tools = new ToolManager({
  root: app.getPath('userData'), home: homedir(), configHome: process.env.XDG_CONFIG_HOME || undefined, codexHome: process.env.CODEX_HOME || undefined,
  headroomInfo: () => headroomService.info(), setupHeadroom: () => headroomService.setup(),
  headroomUrl: () => store.settings.headroomUrl
})
const proxy = new ProxyManager(() => store.settings, {
  unitFile: defaultUnitFile(),
  addonSource: resourcePath('mitmproxy', 'cdp_addon.py'),
  addonTarget: join(app.getPath('userData'), 'cdp_addon.py'),
  legacyUnitFile: userUnitFile(LEGACY_PROXY_UNIT)
})
const clients = new ClientManager([new ClaudeCodeAdapter(), new CodexAdapter()], store, undefined, undefined, undefined, (port) =>
  proxy.ownsPort(port)
)
const subscriptions = new Subscriptions({ root: join(app.getPath('userData'), 'subscriptions'), home: homedir() })
const subscriptionApi = new SubscriptionApi({
  prefs: () => store.settings.api,
  save: (api) => store.update({ api }),
  subscriptions,
  version: app.getVersion(),
  // Through our proxy only while our service holds the port the tool would use (and, for the HTTPS proxy, its CA
  // exists): otherwise the request goes direct, as it would with the proxy off.
  route: async (id) => {
    const { proxyPort, codexPort, caFile } = store.settings
    const ok = id === 'codex' ? await proxy.ownsPort(codexPort) : existsSync(caFile) && (await proxy.ownsPort(proxyPort))
    return ok ? buildProxyEnv(proxyPort, caFile, codexPort) : null
  },
  portOwner: async (port) => {
    const owner = await portOwner(port, run)
    return owner ? `${owner.name} (pid ${owner.pid})` : null
  }
})
/** The command that starts this app. AppImage: the stable .AppImage path; unpacked: the binary; dev: electron + app dir. */
const appCommand = (): string[] =>
  process.env.APPIMAGE ? [process.env.APPIMAGE] : app.isPackaged ? [process.execPath] : [process.execPath, app.getAppPath()]
const autostart = new Autostart(appCommand)

const monitor = new StatusMonitor({
  proxyInfo: () => proxy.info(),
  proxy: async (info) => {
    // When the proxy comes or goes, re-check clients now instead of on their timer.
    // Coming up (even when started outside the app) also ends a hold from Stop.
    // So does a change of the Codex listener or of who holds the ports, so Codex is pulled at once.
    const ports = `${info.listening}/${info.codexListening}/${info.ours}`
    if (wasListening !== null && wasListening !== info.listening) {
      void (info.listening ? clients.resume() : clients.checkNow())
    } else if (portsSeen !== null && portsSeen !== ports) {
      void clients.checkNow()
    }
    wasListening = info.listening
    portsSeen = ports
    return proxyStatus(info)
  },
  compressorInfo: () => headroomService.info(),
  compressor: async (info) => compressorStatus(info, await headroom().health()),
  stats: () => headroom().stats(),
  clients: async () => clients.list
})

function showWindow(): void {
  if (!win || win.isDestroyed()) {
    win = createMainWindow(() => quitting)
    // Poll fast while the user is looking, slowly while the app sits in the tray.
    win.on('show', () => monitor.start(FAST_POLL_MS))
    win.on('hide', () => monitor.start(SLOW_POLL_MS))
  }
  win.show()
  win.focus()
}

function toggleWindow(): void {
  if (win?.isVisible()) win.hide()
  else showWindow()
}

async function setClientEnabled(id: string, enabled: boolean): Promise<ActionResult> {
  const error = await clients.setEnabled(id, enabled)
  const status = await monitor.refresh()
  return error ? { ok: false, error, status } : { ok: true, status }
}

async function confirm(message: string, detail: string, ok: string): Promise<boolean> {
  const options = { type: 'question' as const, buttons: [ok, 'Cancel'], defaultId: 0, cancelId: 1, message, detail }
  const { response } = win && !win.isDestroyed()
    ? await dialog.showMessageBox(win, options)
    : await dialog.showMessageBox(options)
  return response === 0
}

const installLog = (line: string): void => win?.webContents.send(IPC.installLog, line)

/** Null when uv is there; otherwise offers the install guide and returns an error. */
async function requireUv(what: string): Promise<string | null> {
  if (await findUv()) return null
  if (await confirm(`uv is needed to install ${what}`, 'Install uv, then try again. Open the installation guide?', 'Open guide')) {
    void shell.openExternal(UV_GUIDE)
  }
  return 'uv is not installed'
}

/**
 * Asks to stop the process that holds a service port (e.g. a mitmdump or headroom
 * started by hand), then waits for the port to free up.
 */
async function offerToFreePort(err: PortTakenError): Promise<boolean> {
  const ok = await confirm(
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
async function withPortCheck(step: () => Promise<string | null>, retry = step): Promise<string | null> {
  try {
    return await step()
  } catch (err) {
    if (!(err instanceof PortTakenError)) throw err
    if (!(await offerToFreePort(err))) return err.message
    return retry()
  }
}

/** Serialises service actions and turns their outcome into an ActionResult for the UI. */
async function exclusive(fn: () => Promise<string | null>): Promise<ActionResult> {
  if (busy || appUpdates?.current.phase === 'installing') return { ok: false, error: 'another action is still running', status: monitor.current }
  busy = true
  tray?.setBusy(true)
  try {
    const error = await fn()
    const status = await monitor.refresh()
    return error ? { ok: false, error, status } : { ok: error === null, status }
  } catch (err) {
    return { ok: false, error: (err as Error).message, status: await monitor.refresh() }
  } finally {
    busy = false
    tray?.setBusy(false)
  }
}

/** Returns an error message, '' when the user cancelled, or null. */
async function runProxyAction(action: ProxyAction): Promise<string | null> {
  switch (action) {
    case 'install': {
      const noUv = await requireUv('mitmproxy')
      if (noUv) return noUv
      const ok = await confirm(
        'Install mitmproxy and start the proxy?',
        'Runs "uv tool install mitmproxy", then creates and starts the systemd user service ' +
          `ai-desktop-proxy.service on 127.0.0.1:${store.settings.proxyPort} (and :${store.settings.codexPort} for Codex). ` +
          'Only api.anthropic.com and api.openai.com are decrypted; the mitmproxy CA is trusted only by clients you turn on here.',
        'Install'
      )
      if (!ok) return ''
      await proxy.install(installLog)
      installLog('Setting up the service…')
      await proxy.setup()
      installLog('Proxy is running.')
      break
    }
    case 'setup':
    case 'restart': // setup rewrites the unit too, so a restart also applies changed settings
      await proxy.setup()
      break
    case 'start':
      await proxy.start()
      break
    case 'stop':
    case 'remove': {
      const enabled = clients.list.filter((c) => c.enabled).map((c) => c.name)
      if (action === 'remove') {
        const ok = await confirm(
          'Remove the proxy service?',
          'Stops and deletes ai-desktop-proxy.service. mitmproxy itself stays installed.' +
            (enabled.length ? ` Proxy settings are removed from ${enabled.join(', ')} first.` : ''),
          'Remove'
        )
        if (!ok) return ''
      }
      // Clients first, so none of them points at a proxy that is gone.
      await clients.suspendAll()
      await (action === 'stop' ? proxy.stop() : proxy.remove())
      break
    }
  }
  // Stop/remove keep clients held; everything else serves again, so restore them.
  await (action === 'stop' || action === 'remove' ? clients.checkNow() : clients.resume())
  return null
}

const proxyAction = (action: ProxyAction): Promise<ActionResult> =>
  exclusive(() =>
    withPortCheck(
      () => runProxyAction(action),
      // An install already got this far; only the service step is left.
      () => runProxyAction(action === 'install' ? 'setup' : action)
    )
  )

/** headroom actions. Stopping it needs no client changes: the proxy falls back to the API. */
async function runCompressorAction(action: CompressorAction): Promise<string | null> {
  if ((await headroomService.info()).managed === 'external') return 'headroom is managed outside this app; nothing changed'
  const { headroomUrl } = store.settings
  const ep = localEndpoint(headroomUrl)
  switch (action) {
    case 'install': {
      const noUv = await requireUv('headroom')
      if (noUv) return noUv
      if (!ep) return `${headroomUrl} is not a local http URL; change it in Settings to run headroom here`
      const ok = await confirm(
        'Install headroom and start it?',
        `Runs "uv tool install --python ${HEADROOM_PYTHON} ${HEADROOM_PACKAGE}" (a few hundred MB), then creates ` +
          `and starts the systemd user service ai-desktop-proxy-headroom.service on ${ep.host}:${ep.port}.`,
        'Install'
      )
      if (!ok) return ''
      await headroomService.install(installLog)
      installLog('Starting headroom (first start can take a minute)…')
      await headroomService.setup()
      installLog('headroom is running.')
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
      const ok = await confirm(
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

const compressorAction = (action: CompressorAction): Promise<ActionResult> =>
  exclusive(() =>
    withPortCheck(
      () => runCompressorAction(action),
      () => runCompressorAction(action === 'install' ? 'setup' : action)
    )
  )

async function toolAction(id: ToolId, action: ToolAction): Promise<ToolActionResult> {
  const verb = action.startsWith('disconnect-') ? 'Disconnect' : action.startsWith('connect-') ? 'Connect'
    : action === 'dashboard-start' ? 'Start the dashboard of' : action === 'dashboard-stop' ? 'Stop the dashboard of'
    : action === 'remove' || action === 'uninstall' ? 'Remove' : action === 'stop' ? 'Stop' : action === 'start' ? 'Start'
    : action === 'update' ? 'Update' : 'Install'
  const result = await exclusive(async () => {
    const approved = await approveToolAction(tools, id, action, (plan) => confirm(
      `${verb} ${tools.current.find((t) => t.id === id)?.name ?? id}?`,
      plan.detail,
      action.startsWith('dashboard-') ? verb.split(' ')[0] : verb
    ), installLog)
    if (!approved) return ''
    return null
  })
  return { ok: result.ok, error: result.error, tools: tools.current }
}

type ApiResult = { ok: boolean; error?: string; state: Awaited<ReturnType<SubscriptionApi['state']>> }

async function saveApi(input: ApiSettings): Promise<ApiResult> {
  const { proxyPort, codexPort, headroomUrl } = store.settings
  const headroomPort = Number(new URL(headroomUrl).port || 80)
  const invalid = validateApiSettings(input, [
    { port: proxyPort, what: 'the proxy' }, { port: codexPort, what: 'the Codex listener' }, { port: headroomPort, what: 'headroom' }
  ])
  if (invalid) return { ok: false, error: invalid, state: await subscriptionApi.state() }
  await subscriptionApi.save(input)
  const state = await subscriptionApi.state()
  return state.error ? { ok: false, error: state.error, state } : { ok: true, state }
}

/** Installs a subscription tool with npm into ~/.local, after a confirmation that names the command. */
async function installSubscriptionTool(id: keyof typeof SUBSCRIPTIONS): Promise<string | null> {
  if (await subscriptions.program(id)) return null
  const npm = await which('npm', [join(homedir(), '.local', 'bin')])
  if (!npm) return 'npm is not installed; install Node.js first'
  const args = ['install', '--global', '--prefix', join(homedir(), '.local'), SUBSCRIPTIONS[id].npmPackage]
  const ok = await confirm(`Install ${SUBSCRIPTIONS[id].name}?`,
    `Runs:\n${npm} ${args.join(' ')}\n\nThe program goes to ~/.local/bin. Log in to it afterwards on the API tab.`, 'Install')
  if (!ok) return ''
  installLog(`$ ${npm} ${args.join(' ')}`)
  const code = await runStreaming(npm, args, installLog)
  subscriptionApi.invalidate()
  return code === 0 ? null : `npm exited with code ${code}; see the install log`
}

async function apiAction(a: ApiAction): Promise<ApiResult> {
  let error: string | null = null
  try {
    if (a.action === 'regenerate-key') {
      const ok = await confirm('Make a new API key?', 'Programs using the current key stop working until they get the new one.', 'Make new key')
      if (ok) await subscriptionApi.regenerateKey()
    } else if (a.action === 'login') await subscriptions.login(a.provider)
    else if (a.action === 'send-code') subscriptions.sendCode(a.provider, a.code)
    else if (a.action === 'cancel-login') subscriptions.cancel(a.provider)
    else if (a.action === 'logout') {
      const ok = await confirm(`Log ${SUBSCRIPTIONS[a.provider].name} out of the app's login?`,
        'Only the login the app keeps is removed; your own login of the tool stays.', 'Log out')
      if (ok) { await subscriptions.logout(a.provider); subscriptionApi.invalidate() }
    } else if (a.action === 'install') {
      const result = await exclusive(() => installSubscriptionTool(a.provider))
      error = result.ok || result.error === undefined ? null : result.error
    }
  } catch (err) {
    error = (err as Error).message
  }
  const state = await subscriptionApi.state()
  return error ? { ok: false, error, state } : { ok: true, state }
}

async function getSettings(): Promise<UserSettings> {
  const { proxyPort, codexPort, headroomUrl, headroom, autoRepair, checkIntervalSec } = store.settings
  return { proxyPort, codexPort, headroomUrl, headroom, autoRepair, checkIntervalSec, autostart: await autostart.isEnabled() }
}

/**
 * Saves settings and carries them through: services we run move to the new
 * port/URL, then clients are re-pointed at the proxy's new address.
 */
const saveSettings = (input: UserSettings): Promise<ActionResult> =>
  exclusive(async () => {
    const next = { ...input, headroomUrl: normalizeUrl(input.headroomUrl), headroom: normalizeHeadroomOptions(input.headroom) }
    const invalid = validateSettings(next) ?? validateHeadroomOptions(next.headroom)
    if (invalid) return invalid

    const before = { ...store.settings }
    const [proxyInfo, headroomInfo] = await Promise.all([proxy.info(), headroomService.info()])
    await store.update({
      proxyPort: next.proxyPort,
      codexPort: next.codexPort,
      headroomUrl: next.headroomUrl,
      headroom: next.headroom,
      autoRepair: next.autoRepair,
      checkIntervalSec: next.checkIntervalSec
    })
    await autostart.set(next.autostart)

    const urlChanged = before.headroomUrl !== next.headroomUrl
    const unitArgs = (o: typeof next.headroom): string => JSON.stringify([headroomArgs(o), headroomEnv(o)])
    const headroomArgsChanged = urlChanged || unitArgs(before.headroom) !== unitArgs(next.headroom)
    if (headroomArgsChanged && headroomInfo.unit !== 'missing') {
      if (localEndpoint(next.headroomUrl)) {
        const err = await withPortCheck(async () => (await headroomService.setup(), null))
        if (err) return `settings saved, but headroom did not move: ${err}`
      } else {
        await headroomService.stop() // the URL now points elsewhere; our service is not used
      }
    }
    const portsChanged = before.proxyPort !== next.proxyPort || before.codexPort !== next.codexPort
    // No client may point at a port the proxy is leaving; resume() below re-points them.
    if (portsChanged && proxyInfo.unit !== 'missing') await clients.suspendAll()
    if ((urlChanged || portsChanged) && proxyInfo.unit !== 'missing') {
      const err = await withPortCheck(async () => (await proxy.setup(), null))
      if (err) return `settings saved, but the proxy did not restart: ${err}`
    }
    if (before.checkIntervalSec !== next.checkIntervalSec) clients.start()
    await clients.resume() // re-points enabled clients at the new proxy address
    return null
  })

// One instance only: a second launch brings the existing window forward.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', showWindow)

  app.whenReady().then(async () => {
    // First start after the rename from claude-desktop-proxy: bring settings, RTK and autostart along.
    const legacyDir = [LEGACY_SLUG, 'Claude Desktop Proxy'].map((d) => join(app.getPath('appData'), d)).find((d) => existsSync(d))
    const moved = await (legacyDir ? migrateUserData(legacyDir, app.getPath('userData'), homedir()) : Promise.resolve([]))
      .catch((err) => { console.error('Migrating the old settings failed:', err); return [] })
    if (moved.length) console.log(`Carried over from ${LEGACY_SLUG}: ${moved.join(', ')}`)
    await autostart.migrateFrom(LEGACY_AUTOSTART).catch((err) => console.error('Migrating autostart failed:', err))
    await store.load()
    const packageType = await import('node:fs/promises').then((fs) => fs.readFile(join(process.resourcesPath, 'package-type'), 'utf8')).catch(() => '')
    const supported = app.isPackaged && (['deb', 'rpm'].includes(packageType.trim()) || !!process.env.APPIMAGE)
    // deb/rpm: start again ourselves after the install (see relaunch.ts); AppImage keeps electron-updater's own start.
    const hooks = process.env.APPIMAGE ? {} : {
      relaunch: () => relaunchAfterExit([...appCommand(), ...process.argv.slice(app.isPackaged ? 1 : 2)]),
      noNewPrivs: () => noNewPrivs()
    }
    appUpdates = new AppUpdates(supported ? autoUpdater : null, app.getVersion(),
      join(app.getPath('userData'), 'updates.json'), () => busy, Date.now, hooks)
    let notified: string | null = null
    appUpdates.on('change', (state) => {
      win?.webContents.send(IPC.updateChanged, state)
      const ready = state.phase === 'ready' ? state.version : null
      tray?.setUpdate(ready)
      // The window usually sits in the tray, so say once per version that an update is waiting.
      if (ready && ready !== notified && Notification.isSupported()) {
        notified = ready
        const note = new Notification({ title: `AI Desktop Proxy ${ready} is ready`,
          body: 'Open the app and press Update and restart, or use the tray menu.' })
        note.on('click', showWindow)
        note.show()
      }
    })
    ipcMain.handle(IPC.getUpdate, () => appUpdates!.current)
    ipcMain.handle(IPC.updatePreferences, (_e, prefs) => appUpdates!.preferences(prefs))
    ipcMain.handle(IPC.updateAction, (_e, action: string) => {
      if (action === 'check') return appUpdates!.check()
      if (action === 'download') return appUpdates!.download()
      if (action === 'install') return appUpdates!.install()
      throw new Error('Unknown update action')
    })
    void appUpdates.start().catch((err) => console.error('App update check failed:', err))

    ipcMain.handle(IPC.getStatus, () => monitor.current)
    ipcMain.handle(IPC.refreshStatus, async (e) => {
      const step = (progress: CheckProgress): void => { if (!e.sender.isDestroyed()) e.sender.send(IPC.checkProgress, progress) }
      step({ step: 'clients', state: 'running' })
      const list = await clients.checkNow()
      const summary = clientsStatus(list)
      step({ step: 'clients', state: 'done', health: summary.health, detail: summary.detail })
      return monitor.refresh(step)
    })
    ipcMain.handle(IPC.setClientEnabled, (_e, id: string, enabled: boolean) => setClientEnabled(id, enabled))
    ipcMain.handle(IPC.proxyAction, (_e, action: ProxyAction) => proxyAction(action))
    ipcMain.handle(IPC.proxyLogs, () => proxy.logs(80))
    ipcMain.handle(IPC.compressorAction, (_e, action: CompressorAction) => compressorAction(action))
    ipcMain.handle(IPC.compressorLogs, () => headroomService.logs(80))
    ipcMain.handle(IPC.requestDetail, (_e, id: string) => headroom().detail(id))
    ipcMain.handle(IPC.getSettings, () => getSettings())
    ipcMain.handle(IPC.saveSettings, (_e, s: UserSettings) => saveSettings(s))
    ipcMain.handle(IPC.getTools, () => tools.current)
    ipcMain.handle(IPC.checkTools, () => tools.refresh(true))
    ipcMain.handle(IPC.toolAction, (_e, id: ToolId, action: ToolAction) => toolAction(id, action))
    tools.on('change', (items) => win?.webContents.send(IPC.toolsChanged, items))
    ipcMain.handle(IPC.getApi, () => subscriptionApi.state(true))
    ipcMain.handle(IPC.saveApi, (_e, s: ApiSettings) => saveApi(s))
    ipcMain.handle(IPC.apiAction, (_e, a: ApiAction) => apiAction(a))
    let apiPush: NodeJS.Timeout | null = null
    subscriptionApi.on('change', () => {
      // Login output arrives in bursts: one update per burst is enough for the tab.
      if (apiPush) return
      apiPush = setTimeout(() => {
        apiPush = null
        void subscriptionApi.state().then((state) => win?.webContents.send(IPC.apiChanged, state))
      }, 200)
    })
    void subscriptionApi.apply().catch((err) => console.error('Starting the API failed:', err))

    tray = new AppTray({
      show: showWindow,
      toggleWindow,
      refresh: () => void clients.checkNow().then(() => monitor.refresh()),
      setClientEnabled: (id, enabled) => void setClientEnabled(id, enabled),
      proxyAction: (action) =>
        void proxyAction(action).then((r) => {
          if (r.error) dialog.showErrorBox('AI Desktop Proxy', r.error)
        }),
      installUpdate: () => {
        try { appUpdates?.install() } catch (err) { dialog.showErrorBox('AI Desktop Proxy', (err as Error).message) }
      },
      quit: () => {
        quitting = true
        app.quit()
      }
    })

    tray.setUpdate(appUpdates.current.phase === 'ready' ? appUpdates.current.version : null)
    monitor.on('change', (status) => {
      tray?.update(status)
      win?.webContents.send(IPC.statusChanged, status)
    })
    // A config change found by the watcher shows up without waiting for the next poll.
    clients.on('change', () => void monitor.refresh())

    clients.start()
    monitor.start(SLOW_POLL_MS)
    // --hidden starts straight into the tray (used for autostart on login).
    if (!process.argv.includes('--hidden')) showWindow()
    void tools.start().catch((err) => console.error('Tool checks failed:', err))
  })

  // Keep running in the tray when every window is closed.
  app.on('window-all-closed', () => {})
  app.on('before-quit', () => {
    quitting = true
    clients.stop()
    monitor.stop()
    tools.stop()
    void subscriptionApi.stop()
    appUpdates?.stop()
    tray?.destroy()
  })
}
