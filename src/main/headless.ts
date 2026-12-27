import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { IPC, type AppUpdateState } from '@shared/ipc'
import { Core } from './core'
import { run } from './proxy/exec'
import { Supervisor } from './proxy/supervisor'
import { SUBSCRIPTION_IDS } from './subscriptions/cli'
import { takeVaultConfig, type VaultConfig } from './subscriptions/vault'
import { WebServer } from './web'

/**
 * The server build: the app without Electron, for a container. It runs under plain Node, serves the renderer as a
 * web interface, and runs mitmproxy and headroom as its own children (there is no systemd user manager), from the
 * same unit files the desktop writes. There are no client configs to route and no tray;
 * the Overview's clients are the tools the local API runs. Configured from the environment:
 *
 * - ADP_WEB_HOST / ADP_WEB_PORT: the web interface (default 0.0.0.0:8080)
 * - ADP_WEB_PASSWORD or ADP_WEB_PASSWORD_FILE: its password; ADP_WEB_AUTH=none turns the login off
 * - ADP_WEB_ALLOWED_HOSTS: comma-separated Host names the web interface accepts besides 127.0.0.1/localhost
 * - ADP_API_HOST: where the local API listens (default 127.0.0.1; 0.0.0.0 in a pod)
 * - ADP_API_ALLOWED_HOSTS: comma-separated Host names the API accepts besides 127.0.0.1/localhost
 * - ADP_VAULT_URL, _CLIENT_ID, _CLIENT_SECRET, _PASSWORD, _KEY: the agents' vault (subscriptions/vault.ts), all or none;
 *   ADP_VAULT_WRITE=true lets agents add and change its entries, ADP_VAULT_AUTO_APPROVE=true also without approval;
 *   ADP_VAULT_API_REQUESTS=true gives the vault to the agents that answer API requests
 * - ADP_API_PUBLIC_URL: the API's address as callers see it, shown on the API tab
 */

const env = process.env
const list = (v: string | undefined): string[] => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean)
const root = join(__dirname, '../..')
const version = env.ADP_VERSION || (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version
const home = homedir()
const userData = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'ai-desktop-proxy')
const unitDir = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd', 'user')

function password(): string | null {
  if (env.ADP_WEB_AUTH === 'none') return null
  const value = env.ADP_WEB_PASSWORD_FILE ? readFileSync(env.ADP_WEB_PASSWORD_FILE, 'utf8').trim() : env.ADP_WEB_PASSWORD
  if (!value) {
    console.error('Set ADP_WEB_PASSWORD (or ADP_WEB_PASSWORD_FILE) for the web interface, or ADP_WEB_AUTH=none if something in front of it signs users in.')
    process.exit(2)
  }
  if (value.length < 12) console.warn('ADP_WEB_PASSWORD is shorter than 12 characters; use a long random one.')
  return value
}

function vaultConfig(): VaultConfig | null {
  try {
    return takeVaultConfig(env)
  } catch (err) {
    console.error((err as Error).message)
    process.exit(2)
  }
}

// Codex refuses to start when its folder does not exist, and the vault is added to agents in theirs.
for (const dir of [env.CLAUDE_CONFIG_DIR, env.CODEX_HOME]) if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 })

const supervisor = new Supervisor(unitDir, run, (unit, line) => console.log(`[${unit.replace(/\.service$/, '')}] ${line}`))
let web: WebServer | null = null

const core = new Core({
  userData,
  home,
  version,
  resource: (...parts) => join(env.ADP_RESOURCES || join(root, 'resources'), ...parts),
  adapters: [],
  apiClients: true,
  // The MCP servers that need no project folder, for the container's Claude Code and Codex and for API requests.
  tools: ['markitdown', 'context7', 'basic-memory'],
  runner: supervisor.runner,
  vault: vaultConfig(),
  exposure: {
    host: env.ADP_API_HOST || '127.0.0.1',
    allowedHosts: list(env.ADP_API_ALLOWED_HOSTS),
    publicUrl: env.ADP_API_PUBLIC_URL || undefined
  },
  // The API is what a container is for; logins are the app's own, made on the API tab and kept with its data.
  initial: (s) => ({ api: { ...s.api, enabled: true, sources: Object.fromEntries(SUBSCRIPTION_IDS.map((id) => [id, 'app'])) as typeof s.api.sources } })
}, {
  confirm: (message, detail, ok) => web?.confirm(message, detail, ok) ?? Promise.resolve(false),
  openExternal: () => {},
  setBusy: () => {},
  blocked: () => false
})

/** The image is updated by replacing the container, not from inside it. */
const noUpdates = (): AppUpdateState => ({ currentVersion: version, version: null, phase: 'disabled', progress: 0, notes: '', error: null,
  checkedAt: null, autoCheck: false, autoDownload: false })

async function main(): Promise<void> {
  const handlers = {
    ...core.handlers(),
    [IPC.getUpdate]: noUpdates,
    [IPC.updatePreferences]: noUpdates,
    [IPC.updateAction]: noUpdates
  }
  web = new WebServer({ rendererDir: join(root, 'out', 'renderer'), handlers, password: password(), allowedHosts: list(env.ADP_WEB_ALLOWED_HOSTS) })
  const server = web
  core.on('status', (s) => server.broadcast(IPC.statusChanged, s))
  core.on('tools', (items) => server.broadcast(IPC.toolsChanged, items))
  core.on('api', (s) => server.broadcast(IPC.apiChanged, s))
  core.on('log', (line) => server.broadcast(IPC.installLog, line))

  // Services set up before a restart come back, as enabled systemd units do at login.
  const started = await supervisor.startAll()
  if (started.length) console.log(`Started ${started.join(', ')}`)
  await core.start(5_000)
  const port = Number(env.ADP_WEB_PORT || 8080)
  const host = env.ADP_WEB_HOST || '0.0.0.0'
  await server.start(port, host)
  console.log(`AI Desktop Proxy ${version} (server): web interface on http://${host}:${port}, data in ${userData}`)
  if (!existsSync(join(root, 'out', 'renderer', 'index.html'))) console.warn('The renderer is not built (out/renderer); run make build.')

  let stopping = false
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return
    stopping = true
    console.log(`${signal}: stopping`)
    await server.stop()
    await core.stop()
    await supervisor.stopAll()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
