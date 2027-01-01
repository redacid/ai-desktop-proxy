import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '@shared/ipc'
import { Core } from './core'
import type { ClientAdapter } from './clients/types'
import type { Runner } from './proxy/exec'
import { isPortListening } from './proxy-env'

let dir: string
let ports: [number, number]
let core: Core
let agree = true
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

function make(adapter: ClientAdapter, runner: Runner = async () => ({ code: 1, stdout: '', stderr: '' })): Core {
  return new Core({
    userData: join(dir, 'app'), home: dir, version: '0', adapters: [adapter], tools: false, runner,
    initial: () => ({ proxyPort: ports[0], codexPort: ports[1], headroomUrl: 'http://127.0.0.1:1', autoRepair: false })
  }, { confirm: async () => agree, openExternal: () => {}, setBusy: () => {}, blocked: () => false, notice: (title) => { events.push(title) } })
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

describe('the proxy in the app', () => {
  it('starts with the app, survives its restart, and never leaves a client on a proxy that is gone', async () => {
    const adapter = client()
    core = make(adapter)
    await core.start(60_000)
    const status = await core.monitor.refresh()
    expect(status.proxy.health).toBe('ok')
    expect(status.proxyInfo).toMatchObject({ listening: true, codexListening: true, caExists: true })
    const rpc = (channel: string, ...args: unknown[]): Promise<unknown> => Promise.resolve(core.handlers()[channel]({ progress: () => {} } as never, ...(args as never[])))
    expect(await rpc(IPC.agentLog)).toEqual({ on: false })
    expect(await rpc(IPC.agentLog, true)).toEqual({ on: true })
    expect(core.store.settings.logAgents).toBe(true)
    expect(await rpc(IPC.requestBodies, 'unknown')).toBeNull()
    expect(await core.setClientEnabled('claude-code', true)).toMatchObject({ ok: true })
    expect(adapter.ca).toBe(join(dir, 'app', 'proxy-ca', 'ca.pem'))
    expect(existsSync(adapter.ca!)).toBe(true)

    await core.stop() // the app quits
    expect(adapter.ca).toBeNull()
    expect(await isPortListening(ports[0])).toBe(false)
    const saved = JSON.parse(await readFile(join(dir, 'app', 'state.json'), 'utf8'))
    expect(saved).toMatchObject({ proxyOn: true, clients: { 'claude-code': { enabled: true, applied: null } } })

    core = make(adapter) // and starts again, even with automatic repair off
    await core.start(60_000)
    await expect.poll(() => adapter.ca).not.toBeNull()
    expect(events).toEqual(['apply, proxy up', 'remove, proxy up', 'apply, proxy up'])

    expect(core.leavingWarning).toBeNull()
    await fetch(`http://127.0.0.1:${ports[1]}/`, { headers: { host: 'elsewhere' } }).catch(() => {}) // Codex used its port
    expect(await core.proxyAction('restart')).toMatchObject({ ok: true })
    expect(core.leavingWarning).toMatch(/Codex.*login/) // remembered, though nothing is connected
    agree = false
    expect(await core.proxyAction('stop')).toMatchObject({ ok: false })
    expect(adapter.ca).not.toBeNull()
    const [port] = await freePorts()
    expect(await core.saveSettings({ ...(await core.getSettings()), codexPort: port })).toMatchObject({ ok: false })
    expect(core.store.settings.codexPort).toBe(ports[1])
    agree = true
    await core.proxyAction('stop')
    expect(adapter.ca).toBeNull()
    expect(core.store.settings.proxyOn).toBe(false)
    expect((await core.proxyAction('start')).status.proxy.health).toBe('ok')
    expect(adapter.ca).not.toBeNull()
  }, 20_000)

  it('takes the clients off for a restart, and keeps its ports while one cannot be taken off', async () => {
    const adapter = client()
    core = make(adapter)
    await core.start(60_000)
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
    expect(core.store.settings).toMatchObject({ proxyPort: ports[0] })
    expect(await core.releaseClients()).toEqual(['Claude Code'])
    adapter.locked = false
  }, 20_000)

  it('moves with its clients to a new port, and says why it could not start', async () => {
    const adapter = client()
    core = make(adapter)
    await core.start(60_000)
    await core.setClientEnabled('claude-code', true)
    const settings = await core.getSettings()
    const [port] = await freePorts()
    expect((await core.saveSettings({ ...settings, proxyPort: port })).error).toBeUndefined()
    expect([await isPortListening(ports[0]), await isPortListening(port)]).toEqual([false, true])
    expect(adapter.ca).not.toBeNull()
    await core.stop()

    const other = createServer()
    await new Promise<void>((r) => other.listen(ports[1], '127.0.0.1', () => r()))
    core = make(adapter)
    await core.start(60_000)
    expect((await core.monitor.refresh()).proxy).toMatchObject({ health: 'down', detail: expect.stringMatching(/EADDRINUSE/) })
    expect(await isPortListening(port)).toBe(false)
    await new Promise((r) => other.close(r))
  }, 20_000)
})

describe('an installation that still runs mitmproxy', () => {
  const unit = (): string => join(dir, 'config', 'systemd', 'user', 'ai-desktop-proxy.service')
  let calls: string[]
  let active: boolean
  /** The old service: `disable --now` ends it unless `stubborn`. */
  const systemd = (stubborn = false): Runner => async (cmd, args) => {
    if (cmd !== 'systemctl') return { code: 1, stdout: '', stderr: '' }
    calls.push(args.slice(1).join(' '))
    if (args.includes('disable') && !stubborn) active = false
    return { code: args.includes('is-active') && !active ? 3 : 0, stdout: '', stderr: '' }
  }

  beforeEach(async () => {
    calls = []
    active = true
    await mkdir(join(dir, 'config', 'systemd', 'user'), { recursive: true })
    await mkdir(join(dir, 'app'))
    await writeFile(unit(), 'ExecStart=mitmdump\n')
    await writeFile(join(dir, 'app', 'cdp_addon.py'), '')
    await writeFile(join(dir, 'app', 'state.json'), JSON.stringify({
      proxyEngine: 'mitmproxy', caFile: '/old.pem', proxyPort: ports[0], codexPort: ports[1], headroomUrl: 'http://127.0.0.1:1',
      clients: { 'claude-code': { enabled: true, applied: { proxyUrl: `http://127.0.0.1:${ports[0]}`, caFile: '/old.pem', noProxyAdded: [] } } }
    }))
  })

  it('moves to the proxy in the app, clients first', async () => {
    const adapter = client()
    adapter.ca = '/old.pem'
    core = make(adapter, systemd())
    await core.start(60_000)
    expect(events).toEqual(['remove, proxy down', 'apply, proxy up', 'The proxy now runs inside the app'])
    expect(adapter.ca).toBe(join(dir, 'app', 'proxy-ca', 'ca.pem'))
    expect(calls).toContain('disable --now ai-desktop-proxy.service')
    expect([existsSync(unit()), existsSync(join(dir, 'app', 'cdp_addon.py'))]).toEqual([false, false])
    await core.store.update({})
    const saved = JSON.parse(await readFile(join(dir, 'app', 'state.json'), 'utf8'))
    expect(saved).toMatchObject({ proxyOn: true })
    expect(Object.keys(saved)).not.toEqual(expect.arrayContaining(['proxyEngine']))
    expect(saved.caFile).toBeUndefined()
  }, 20_000)

  it('leaves the old service alone while a client cannot be taken off it, and moves on Start', async () => {
    const adapter = client()
    adapter.ca = '/old.pem'
    adapter.locked = true
    core = make(adapter, systemd())
    await core.start(60_000)
    expect(existsSync(unit())).toBe(true)
    expect(calls).not.toContain('disable --now ai-desktop-proxy.service')
    expect((await core.monitor.refresh()).proxy).toMatchObject({ health: 'down', detail: expect.stringMatching(/Claude Code/) })
    adapter.locked = false
    expect(await core.proxyAction('start')).toMatchObject({ ok: true })
    expect(existsSync(unit())).toBe(false)
    expect(adapter.ca).toBe(join(dir, 'app', 'proxy-ca', 'ca.pem'))
  }, 30_000)

  it('keeps the unit when the service does not stop', async () => {
    core = make(client(), systemd(true))
    await core.start(60_000)
    expect(existsSync(unit())).toBe(true)
    expect((await core.monitor.refresh()).proxy.detail).toMatch(/could not be stopped/)
  }, 20_000)
})
