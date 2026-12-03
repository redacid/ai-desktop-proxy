import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { noNewPrivs, relaunchAfterExit } from './relaunch'

describe('relaunchAfterExit', () => {
  it('starts the command only after the process has exited, with its arguments and without ELECTRON_RUN_AS_NODE', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'adp-relaunch-'))
    const out = join(dir, 'started.json')
    // The "old app": exits after 400 ms.
    const old = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 400)'])
    const exited = new Promise<number>((resolve) => old.on('exit', () => resolve(Date.now())))
    const script = `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ at: Date.now(), args: process.argv.slice(1), node: process.env.ELECTRON_RUN_AS_NODE ?? null }))`
    relaunchAfterExit([process.execPath, '-e', script, '--', '--hidden'], process.execPath, old.pid!)
    const exitedAt = await exited
    let started: { at: number; args: string[]; node: string | null } | null = null
    for (let i = 0; i < 50 && !started; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      started = JSON.parse(await fs.readFile(out, 'utf8').catch(() => 'null')) as typeof started
    }
    expect(started).not.toBeNull()
    expect(started!.at).toBeGreaterThanOrEqual(exitedAt)
    expect(started!.args).toEqual(['--hidden'])
    expect(started!.node).toBeNull()
    await fs.rm(dir, { recursive: true, force: true })
  })
})

describe('noNewPrivs', () => {
  it('reads the flag from the process status', () => {
    expect(noNewPrivs(() => 'Name:\tx\nNoNewPrivs:\t1\nSeccomp:\t0\n')).toBe(true)
    expect(noNewPrivs(() => 'NoNewPrivs:\t0\n')).toBe(false)
    expect(noNewPrivs(() => { throw new Error('no /proc') })).toBe(false)
  })
})
