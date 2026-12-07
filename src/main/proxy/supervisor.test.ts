import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { renderUnit } from './systemd'
import { parseUnit, splitQuoted, Supervisor } from './supervisor'

const dirs: string[] = []
let sup: Supervisor | null = null

afterEach(async () => {
  await sup?.stopAll()
  sup = null
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const waitFor = async (cond: () => boolean | Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 100 && !(await cond()); i++) await new Promise((r) => setTimeout(r, 30))
}

describe('parseUnit', () => {
  it('reads back exactly what renderUnit wrote', () => {
    const args = ['--set', 'a=$HOME 100%', 'with "quotes" and \\ backslash', '']
    const text = renderUnit({ description: 'x', exec: '/opt/bin/tool', args, env: { K: 'v $x' }, unsetEnv: ['HTTPS_PROXY', 'http_proxy'] })
    expect(parseUnit(text)).toEqual({ exec: '/opt/bin/tool', args, env: { K: 'v $x' }, unsetEnv: ['HTTPS_PROXY', 'http_proxy'], restartSec: 2 })
  })
  it('refuses what it cannot read', () => {
    expect(() => splitQuoted('bare')).toThrow(/unquoted/)
    expect(() => parseUnit('[Service]\n')).toThrow(/ExecStart/)
  })
})

describe('Supervisor', () => {
  it('runs a unit as a child, answers systemctl and journalctl, and restarts it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adp-sup-'))
    dirs.push(dir)
    const script = 'console.log("hello " + process.env.GREETING); setInterval(() => {}, 1000)'
    writeFileSync(join(dir, 'demo.service'), renderUnit({ description: 'demo', exec: process.execPath, args: ['-e', script], env: { GREETING: 'pod' } })
      .replace('RestartSec=2', 'RestartSec=0.05'))
    const other: string[] = []
    sup = new Supervisor(dir, async (cmd) => { other.push(cmd); return { code: 0, stdout: '', stderr: '' } })
    const ctl = (...a: string[]) => sup!.runner('systemctl', ['--user', ...a])

    expect((await ctl('is-active', '--quiet', 'demo.service')).code).not.toBe(0)
    expect(await sup.startAll()).toEqual(['demo.service'])
    expect((await ctl('is-active', '--quiet', 'demo.service')).code).toBe(0)
    const pid = Number((await ctl('show', '-p', 'MainPID', '--value', 'demo.service')).stdout)
    expect(pid).toBeGreaterThan(0)
    await waitFor(async () => (await sup!.runner('journalctl', ['--user', '-u', 'demo.service', '-n', '5'])).stdout.includes('hello pod'))
    expect((await sup.runner('journalctl', ['--user', '-u', 'demo.service', '-n', '5'])).stdout).toContain('hello pod')

    // Restart=always: a crash brings it back with a new pid.
    process.kill(pid, 'SIGKILL')
    await waitFor(() => sup!.pid('demo.service') > 0 && sup!.pid('demo.service') !== pid)
    expect(sup.pid('demo.service')).not.toBe(pid)

    // A stop is not undone by the restart policy.
    await ctl('stop', 'demo.service')
    await new Promise((r) => setTimeout(r, 150))
    expect(sup.pid('demo.service')).toBe(0)

    await sup.runner('ss', ['-Hltnp'])
    expect(other).toEqual(['ss'])
  })
})
