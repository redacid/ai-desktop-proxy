import { noNewPrivs, relaunchAfterExit } from './relaunch'
import { AppUpdates } from './updates'
import { autoUpdater } from 'electron-updater'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, safeStorage, shell } from 'electron'
import { IPC, type AppStatus, type AppUpdateState, type ApiState, type ToolInfo } from '@shared/ipc'
import { Autostart } from './autostart'
import { ClaudeCodeAdapter } from './clients/claude-code'
import { CodexAdapter } from './clients/codex'
import { Core } from './core'
import { LEGACY_AUTOSTART, LEGACY_SLUG, migrateUserData } from './rename'
import type { SecretBox } from './subscriptions/vault-manager'
import { AppTray } from './tray'
import { createMainWindow } from './window'

const FAST_POLL_MS = 5_000 // window visible
const SLOW_POLL_MS = 30_000 // window hidden in the tray

let win: BrowserWindow | null = null
let tray: AppTray | null = null
let quitting = false
let stopping = false
let stopped = false
/** How long a restart for an update waits for requests being answered, and how long quitting may take besides. */
const UPDATE_GRACE_MS = 15_000
const STOP_LIMIT_MS = 10_000

// One userData dir for dev and packaged builds (Electron would derive it from productName there).
app.setPath('userData', join(app.getPath('appData'), 'ai-desktop-proxy'))
let appUpdates: AppUpdates | null = null
/** The command that starts this app. AppImage: the stable .AppImage path; unpacked: the binary; dev: electron + app dir. */
const appCommand = (): string[] =>
  process.env.APPIMAGE ? [process.env.APPIMAGE] : app.isPackaged ? [process.execPath] : [process.execPath, app.getAppPath()]
const autostart = new Autostart(appCommand)

async function confirm(message: string, detail: string, ok: string): Promise<boolean> {
  // An agent can cause a question while the window is in the tray; a dialog of a hidden window may not show.
  if (win && !win.isDestroyed() && !win.isVisible()) showWindow()
  const options = { type: 'question' as const, buttons: [ok, 'Cancel'], defaultId: 0, cancelId: 1, message, detail }
  const { response } = win && !win.isDestroyed()
    ? await dialog.showMessageBox(win, options)
    : await dialog.showMessageBox(options)
  return response === 0
}

/** The system keyring; without one Electron would "encrypt" with a password anybody can look up. */
const secrets: SecretBox = {
  available: async () => (await safeStorage.isAsyncEncryptionAvailable()) && !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend()),
  encrypt: async (text) => (await safeStorage.encryptStringAsync(text)).toString('base64'),
  decrypt: async (data) => (await safeStorage.decryptStringAsync(Buffer.from(data, 'base64'))).result
}

const core = new Core({
  userData: app.getPath('userData'),
  home: homedir(),
  version: app.getVersion(),
  adapters: [new ClaudeCodeAdapter(), new CodexAdapter()],
  tools: true,
  autostart,
  secrets
}, {
  confirm,
  openExternal: (url) => void shell.openExternal(url),
  setBusy: (busy) => tray?.setBusy(busy),
  blocked: () => appUpdates?.current.phase === 'installing',
  notice: (title, body) => { if (Notification.isSupported()) new Notification({ title, body }).show() }
})
const { clients, monitor } = core

/** Quit from the tray or the menu: asks first when agent sessions may still use the proxy. */
async function quit(): Promise<void> {
  const warning = core.leavingWarning
  if (warning && !(await confirm('Quit and stop the proxy?', warning, 'Quit'))) return
  quitting = true
  app.quit()
}

/** Takes the clients off the proxy should this process crash or be killed (guard.ts). */
let guard: ChildProcess | null = null
function startGuard(): void {
  guard = spawn(process.execPath, [join(__dirname, 'guard.js'), app.getPath('userData'), String(process.pid)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'ignore', 'ignore'], detached: true })
  guard.on('error', (err) => console.error('Starting the guard failed:', err))
  guard.stdin?.on('error', () => {})
  guard.unref()
}

/** Installing an update ends the app too, and the ports stay free until it is back. */
async function installUpdate(): Promise<AppUpdateState> {
  const warning = appUpdates!.current.phase === 'ready' ? core.leavingWarning : null
  if (warning && !(await confirm('Update and restart?', warning, 'Update and restart'))) return appUpdates!.current
  return appUpdates!.install()
}

const within = <T>(ms: number, work: Promise<T>, otherwise: T): Promise<T> =>
  Promise.race([work, new Promise<T>((r) => setTimeout(() => r(otherwise), ms))])

/** Ends the app's work; false when the user chose to stay because a client still points at the proxy. */
async function leave(graceMs: number): Promise<boolean> {
  // null: no answer in time or an error, so the settings may still be there.
  const stuck = await within<string[] | null>(STOP_LIMIT_MS, core.releaseClients().catch(() => null), null)
  if (stuck?.length !== 0 && !(await confirm('Quit anyway?',
    `The proxy settings could not be removed from ${stuck?.join(', ') ?? 'the agents'}. After quitting, such an agent keeps sending requests, with its login, to a port this app no longer holds and another program could take. Check the config file first.`, 'Quit anyway'))) {
    stopping = quitting = false
    await core.keepClients()
    return false
  }
  await within(graceMs + STOP_LIMIT_MS, core.stop(graceMs), undefined)
  return true
}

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
    const packageType = await import('node:fs/promises').then((fs) => fs.readFile(join(process.resourcesPath, 'package-type'), 'utf8')).catch(() => '')
    const supported = app.isPackaged && (['deb', 'rpm'].includes(packageType.trim()) || !!process.env.APPIMAGE)
    // deb/rpm: start again ourselves after the install (see relaunch.ts); AppImage keeps electron-updater's own start.
    const hooks = process.env.APPIMAGE ? {} : {
      relaunch: () => relaunchAfterExit([...appCommand(), ...process.argv.slice(app.isPackaged ? 1 : 2)]),
      noNewPrivs: () => noNewPrivs()
    }
    appUpdates = new AppUpdates(supported ? autoUpdater : null, app.getVersion(),
      join(app.getPath('userData'), 'updates.json'), () => core.isBusy, Date.now, hooks)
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
      if (action === 'install') return installUpdate()
      throw new Error('Unknown update action')
    })
    void appUpdates.start().catch((err) => console.error('App update check failed:', err))

    for (const [channel, handler] of Object.entries(core.handlers())) {
      ipcMain.handle(channel, (e, ...args) => {
        // Check progress goes only to the window that asked.
        const progress = (p: unknown): void => { if (!e.sender.isDestroyed()) e.sender.send(IPC.checkProgress, p) }
        return handler({ progress }, ...(args as never[]))
      })
    }
    core.on('tools', (items: ToolInfo[]) => win?.webContents.send(IPC.toolsChanged, items))
    core.on('api', (state: ApiState) => win?.webContents.send(IPC.apiChanged, state))
    core.on('log', (line: string) => win?.webContents.send(IPC.installLog, line))
    core.on('status', (status: AppStatus) => {
      tray?.update(status)
      win?.webContents.send(IPC.statusChanged, status)
    })

    tray = new AppTray({
      show: showWindow,
      toggleWindow,
      refresh: () => void clients.checkNow().then(() => monitor.refresh()),
      setClientEnabled: (id, enabled) => void core.setClientEnabled(id, enabled),
      proxyAction: (action) =>
        void core.proxyAction(action).then((r) => {
          if (r.error) dialog.showErrorBox('AI Desktop Proxy', r.error)
        }),
      installUpdate: () => void installUpdate().catch((err) => dialog.showErrorBox('AI Desktop Proxy', (err as Error).message)),
      quit: () => void quit()
    })

    tray.setUpdate(appUpdates.current.phase === 'ready' ? appUpdates.current.version : null)
    // Electron's own menu, but with our Quit: its Ctrl+Q would skip the question.
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: 'File', submenu: [{ label: 'Quit', accelerator: 'Ctrl+Q', click: () => void quit() }] },
      { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }
    ]))
    startGuard()
    await core.start(SLOW_POLL_MS)
    // --hidden starts straight into the tray (used for autostart on login).
    if (!process.argv.includes('--hidden')) showWindow()
  })

  // Keep running in the tray when every window is closed.
  app.on('window-all-closed', () => {})
  app.on('before-quit', (e) => {
    quitting = true
    if (stopped) return
    // The clients must be off the proxy before it goes, so quitting waits for that.
    e.preventDefault()
    if (stopping) return
    stopping = true
    const grace = appUpdates?.current.phase === 'installing' ? UPDATE_GRACE_MS : 0
    void leave(grace).catch((err) => console.error('Stopping failed:', err)).then((left) => {
      if (left === false) return
      stopped = true
      guard?.kill('SIGKILL') // the clients are off already, and the next start may be near
      appUpdates?.stop()
      tray?.destroy()
      tray = null // a status check still running must not touch it
      app.quit()
    })
  })
}
