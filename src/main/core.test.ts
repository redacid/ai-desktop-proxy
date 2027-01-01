import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '@shared/ipc'
import { Core } from './core'
import type { ClientAdapter } from './clients/types'
import { isPortListening } from './proxy-env'

let dir: string
let ports: [number, number]
let core: Core
const events: string[] = []

/** A client config kept in memory; notes whether the proxy served when it changed. */
function client(): ClientAdapter & { ca: string | null; locked: boolean } {
  const c = {
    id: 'claude-code', name: 'Claude Code', configPath: '/nowhere', ca: null as string | null, locked: false,
    watchPaths: () => [],
    inspect: async () => ({ state: c.ca ? 'applied' as const : 'absent' as const, detail: '' }),
    apply: async (env: { proxyUrl: string; caFile: string }) => {
      events.push(`apply, proxy ${await isPortListening(ports[0]) ? 'up' : 'down'}`)
      c.ca = env.caFile
      return { proxyUrl: env.proxyUrl, caFile: env.caFile, noProxyAdded: [] }
    },
    remove: async () => {
      if (c.locked) throw new Error('read-only')
      events.push(`remove, proxy ${await isPortListening(ports[0]) ? 'up' : 'down'}`)
      c.ca = null
    }
  }
  return c as unknown as ClientAdapter & { ca: string | null; locked: boolean }
}

async function freePorts(): Promise<[number, number]> {
  const servers = [createServer(), createServer()]
  const found = await Promise.all(servers.map((s) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)))))
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))))
  return found as [number, number]
}

function make(adapter: ClientAdapter, confirm = true): Core {
  return new Core({
    userData: join(dir, 'app'), home: dir, version: '0', resource: (...p) => join(dir, ...p), adapters: [adapter], tools: false,
    runner: async () => ({ code: 1, stdout: '', stderr: '' }),
    initial: () => ({ proxyPort: ports[0], codexPort: ports[1], headroomUrl: 'http://127.0.0.1:1', autoRepair: false })
  }, { confirm: async () => confirm, openExternal: () => {}, setBusy: () => {}, blocked: () => false })
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'adp-core-'))
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'config'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude'))
  vi.stubEnv('CODEX_HOME', join(dir, 'codex'))
  ports = await freePorts()
  events.length = 0
})
afterEach(async () => {
  await core.stop()
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

describe('built-in proxy in the app', () => {
  it('is switched to, survives a restart of the app, and never leaves a client on a proxy that is gone', async () => {
    const adapter = client()
    core = make(adapter)
    await core.start(60_000)
    expect((await core.getSettings()).proxyEngine).toBe('mitmproxy')
    const result = await core.saveSettings({ ...(await core.getSettings()), proxyEngine: 'builtin' })
    expect(result.error).toBeUndefined()
    expect(result.status.proxy.health).toBe('ok')
    expect(result.status.proxyInfo).toMatchObject({ engine: 'builtin', ours: true, caExists: true })
    const rpc = (channel: string, ...args: unknown[]): Promise<unknown> => Promise.resolve(core.handlers()[channel]({ progress: () => {} } as never, ...(args as never[])))
    expect(await rpc(IPC.agentLog)).toEqual({ on: false, available: true })
    expect(await rpc(IPC.agentLog, true)).toEqual({ on: true, available: true })
    expect(core.store.settings.logAgents).toBe(true)
    expect(await rpc(IPC.requestBodies, 'unknown')).toBeNull()
    expect(await core.setClientEnabled('claude-code', true)).toMatchObject({ ok: true })
    expect(adapter.ca).toBe(join(dir, 'app', 'proxy-ca', 'ca.pem'))
    expect(existsSync(adapter.ca!)).toBe(true)

    await core.stop() // the app quits
    expect(adapter.ca).toBeNull()
    expect(await isPortListening(ports[0])).toBe(false)
    const saved = JSON.parse(await readFile(join(dir, 'app', 'state.json'), 'utf8'))
    expect(saved).toMatchObject({ proxyEngine: 'builtin', builtinOn: true, clients: { 'claude-code': { enabled: true, applied: null } } })

    core = make(adapter) // and starts again, even with automatic repair off
    await core.start(60_000)
    await expect.poll(() => adapter.ca).not.toBeNull()
    expect(events).toEqual(['apply, proxy up', 'remove, proxy up', 'apply, proxy up'])

    await core.proxyAction('stop')
    expect(adapter.ca).toBeNull()
    expect(core.store.settings.builtinOn).toBe(false)
    expect((await core.proxyAction('start')).status.proxy.health).toBe('ok')
    expect(adapter.ca).not.toBeNull()
  }, 20_000)

  it('takes the clients off for a restart, and keeps its ports while one cannot be taken off', async () => {
    const adapter = client()
    core = make(adapter)
    await core.start(60_000)
    await core.saveSettings({ ...(await core.getSettings()), proxyEngine: 'builtin' })
    await core.setClientEnabled('claude-code', true)
    events.length = 0
    expect(await core.proxyAction('restart')).toMatchObject({ ok: true })
    expect(events).toEqual(['remove, proxy up', 'apply, proxy up'])

    adapter.locked = true
    for (const action of ['restart', 'stop'] as const) {
      expect((await core.proxyAction(action)).error).toMatch(/keeps running.*Claude Code/)
      expect(await isPortListening(ports[0])).toBe(true)
    }
    const settings = await core.getSettings()
    const [port] = await freePorts()
    expect((await core.saveSettings({ ...settings, proxyPort: port })).error).toMatch(/nothing was saved/)
    expect((await core.saveSettings({ ...settings, proxyEngine: 'mitmproxy', proxyPort: port })).error).toMatch(/nothing was saved/)
    expect(core.store.settings).toMatchObject({ proxyEngine: 'builtin', proxyPort: ports[0] })
    expect(await isPortListening(ports[0])).toBe(true)
    expect(await core.releaseClients()).toEqual(['Claude Code'])
    adapter.locked = false
  }, 20_000)

  it('does not stop or replace mitmproxy while a client cannot be taken off', async () => {
    const adapter = client()
    core = make(adapter)
    await core.start(60_000)
    await core.store.updateClient('claude-code', { enabled: true })
    adapter.locked = true
    for (const action of ['stop', 'remove'] as const) expect((await core.proxyAction(action)).error).toMatch(/keeps running/)
    const [port] = await freePorts()
    const result = await core.saveSettings({ ...(await core.getSettings()), proxyEngine: 'builtin', proxyPort: port })
    expect(result.error).toMatch(/nothing was saved/)
    expect(core.store.settings).toMatchObject({ proxyEngine: 'mitmproxy', proxyPort: ports[0] })
    adapter.locked = false
  }, 20_000)

  it('changes nothing when the switch is declined, and names a taken port', async () => {
    const adapter = client()
    core = make(adapter, false)
    await core.start(60_000)
    const input = { ...(await core.getSettings()), proxyEngine: 'builtin' as const }
    const declined = await core.saveSettings({ ...input, proxyPort: ports[1], codexPort: ports[0] })
    expect(declined).toMatchObject({ ok: false })
    expect(core.store.settings).toMatchObject({ proxyEngine: 'mitmproxy', proxyPort: ports[0] })
    await core.stop()

    core = make(adapter)
    await core.start(60_000)
    const other = createServer()
    await new Promise<void>((r) => other.listen(ports[1], '127.0.0.1', () => r()))
    const result = await core.saveSettings(input)
    expect(result.error).toMatch(/EADDRINUSE/)
    expect(result.status.proxy).toMatchObject({ health: 'down' })
    expect(await isPortListening(ports[0])).toBe(false)
    await new Promise((r) => other.close(r))
  }, 20_000)
})
