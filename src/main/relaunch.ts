import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'

/**
 * Starting the app again after an update, without Electron's `app.relaunch()`: Chromium launches that new
 * process with no_new_privs set, and a process with no_new_privs (and everything it starts) can never gain
 * privileges through a setuid program, so the next update's `pkexec` fails before it even asks for a password.
 */

/**
 * Waits until the process `pid` has exited (the app holds a single-instance lock until then), then starts
 * `program` with `args`, detached. Runs as a plain Node script: argv is [node, pid, program, ...args].
 */
const WAITER = `
const { spawn } = require('node:child_process')
const [pid, program, ...args] = process.argv.slice(1)
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const started = Date.now()
const poll = () => {
  try {
    process.kill(Number(pid), 0)
    if (Date.now() - started < 60000) return setTimeout(poll, 200)
  } catch {}
  spawn(program, args, { detached: true, stdio: 'ignore', env }).unref()
}
poll()
`

/**
 * Starts `command` (program and arguments) once this process has exited. `node` runs the waiter: in Electron the
 * app's own binary with ELECTRON_RUN_AS_NODE.
 */
export function relaunchAfterExit(command: string[], node = process.execPath, pid = process.pid): void {
  spawn(node, ['-e', WAITER, String(pid), ...command], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  }).unref()
}

/** True when this process cannot gain privileges through setuid programs such as pkexec. */
export function noNewPrivs(status = (): string => readFileSync('/proc/self/status', 'utf8')): boolean {
  try {
    return /^NoNewPrivs:\s*1\s*$/m.test(status())
  } catch {
    return false
  }
}
