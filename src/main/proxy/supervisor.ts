import { spawn, type ChildProcess } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { Runner, RunResult } from './exec'

/**
 * Stands in for the systemd user manager where there is none (a container). The proxy and headroom managers keep
 * writing their unit files and calling `systemctl --user` / `journalctl --user`; this runner answers those calls by
 * running each unit's ExecStart as a child process, restarting it like `Restart=always`, and keeping its output.
 * Every other command goes to the real runner.
 */

export interface UnitCommand {
  exec: string
  args: string[]
  env: Record<string, string>
  unsetEnv: string[]
  restartSec: number
}

/** Splits a value written by `quoteArg` sequences back into arguments (inverse of systemd.ts quoting). */
export function splitQuoted(line: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < line.length) {
    if (line[i] === ' ') { i++; continue }
    if (line[i] !== '"') throw new Error(`unquoted argument in unit: ${line.slice(i, i + 20)}`)
    let arg = ''
    i++
    for (;;) {
      if (i >= line.length) throw new Error('unterminated quote in unit')
      const c = line[i]
      if (c === '"') { i++; break }
      if (c === '\\') { arg += line[i + 1]; i += 2; continue }
      if ((c === '$' || c === '%') && line[i + 1] === c) { arg += c; i += 2; continue }
      arg += c
      i++
    }
    out.push(arg)
  }
  return out
}

/** Reads the parts of a unit written by `renderUnit` that a supervisor needs. */
export function parseUnit(text: string): UnitCommand {
  let argv: string[] = []
  const env: Record<string, string> = {}
  let unsetEnv: string[] = []
  let restartSec = 2
  for (const line of text.split('\n')) {
    const eq = line.indexOf('=')
    if (eq < 0) continue
    const key = line.slice(0, eq)
    const value = line.slice(eq + 1)
    if (key === 'ExecStart') argv = splitQuoted(value)
    else if (key === 'Environment') {
      for (const pair of splitQuoted(value)) {
        const at = pair.indexOf('=')
        if (at > 0) env[pair.slice(0, at)] = pair.slice(at + 1)
      }
    } else if (key === 'UnsetEnvironment') unsetEnv = value.split(' ').filter(Boolean)
    else if (key === 'RestartSec') restartSec = Number(value) || restartSec
  }
  if (!argv.length) throw new Error('unit has no ExecStart')
  return { exec: argv[0], args: argv.slice(1), env, unsetEnv, restartSec }
}

const LOG_LINES = 500

interface Service {
  child: ChildProcess | null
  wanted: boolean
  timer: NodeJS.Timeout | null
  log: string[]
}

export class Supervisor {
  private readonly services = new Map<string, Service>()

  constructor(
    /** Where the managers write unit files (~/.config/systemd/user). */
    private readonly unitDir: string,
    private readonly fallback: Runner,
    /** Each line of a service's output, e.g. to the container log. */
    private readonly onLine: (unit: string, line: string) => void = () => {}
  ) {}

  /** A Runner that serves systemctl/journalctl from this supervisor. */
  readonly runner: Runner = async (cmd, args) => {
    if (cmd === 'systemctl' && args[0] === '--user') return this.systemctl(args.slice(1))
    if (cmd === 'journalctl' && args[0] === '--user') return this.journalctl(args.slice(1))
    return this.fallback(cmd, args)
  }

  private service(unit: string): Service {
    let s = this.services.get(unit)
    if (!s) this.services.set(unit, (s = { child: null, wanted: false, timer: null, log: [] }))
    return s
  }

  /** Starts every unit that has a unit file, as systemd does for enabled units at login. */
  async startAll(): Promise<string[]> {
    const names = await fs.readdir(this.unitDir).catch(() => [] as string[])
    const units = names.filter((n) => n.endsWith('.service'))
    for (const unit of units) await this.start(unit).catch((err) => this.note(unit, `start failed: ${(err as Error).message}`))
    return units
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.services.keys()].map((unit) => this.stop(unit)))
  }

  pid(unit: string): number {
    return this.services.get(unit)?.child?.pid ?? 0
  }

  async start(unit: string): Promise<void> {
    const s = this.service(unit)
    s.wanted = true
    if (s.child) return
    const cmd = parseUnit(await fs.readFile(join(this.unitDir, unit), 'utf8'))
    this.spawn(unit, s, cmd)
  }

  async stop(unit: string): Promise<void> {
    const s = this.services.get(unit)
    if (!s) return
    s.wanted = false
    if (s.timer) clearTimeout(s.timer)
    s.timer = null
    const child = s.child
    if (!child) return
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => child.kill('SIGKILL'), 10_000)
      child.once('exit', () => { clearTimeout(kill); resolve() })
      child.kill('SIGTERM')
    })
  }

  private spawn(unit: string, s: Service, cmd: UnitCommand): void {
    const env = { ...process.env, ...cmd.env }
    for (const name of cmd.unsetEnv) delete env[name]
    const child = spawn(cmd.exec, cmd.args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    s.child = child
    // Output arrives in chunks that may end mid-line; keep the rest until its newline.
    const lines = (): ((data: Buffer) => void) => {
      let rest = ''
      return (data) => {
        const parts = (rest + data.toString('utf8')).split('\n')
        rest = parts.pop() ?? ''
        for (const line of parts) if (line.trim()) this.note(unit, line)
      }
    }
    child.stdout?.on('data', lines())
    child.stderr?.on('data', lines())
    child.on('error', (err) => this.note(unit, `could not start ${cmd.exec}: ${err.message}`))
    child.on('exit', (code, signal) => {
      if (s.child === child) s.child = null
      this.note(unit, `exited (${signal ?? `code ${code}`})`)
      if (!s.wanted) return
      // Restart=always, re-reading the unit in case setup rewrote it meanwhile.
      s.timer = setTimeout(() => {
        s.timer = null
        if (s.wanted && !s.child) void this.start(unit).catch((err) => this.note(unit, `restart failed: ${(err as Error).message}`))
      }, cmd.restartSec * 1000)
    })
  }

  private note(unit: string, line: string): void {
    const s = this.service(unit)
    s.log.push(`${new Date().toISOString()} ${line}`)
    if (s.log.length > LOG_LINES) s.log.splice(0, s.log.length - LOG_LINES)
    this.onLine(unit, line)
  }

  private async systemctl(args: string[]): Promise<RunResult> {
    const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })
    const [verb, ...rest] = args
    const unit = rest.filter((a) => !a.startsWith('-')).pop() ?? ''
    try {
      switch (verb) {
        case 'daemon-reload':
        case 'enable':
          return ok()
        case 'start':
          await this.start(unit)
          return ok()
        case 'restart':
          await this.stop(unit)
          await this.start(unit)
          return ok()
        case 'stop':
        case 'disable':
          await this.stop(unit)
          return ok()
        case 'is-active':
          return this.pid(unit) ? ok('active') : { code: 3, stdout: 'inactive', stderr: '' }
        case 'show':
          return ok(`${this.pid(unit)}\n`)
        default:
          return { code: 1, stdout: '', stderr: `unsupported: systemctl --user ${args.join(' ')}` }
      }
    } catch (err) {
      return { code: 1, stdout: '', stderr: (err as Error).message }
    }
  }

  private async journalctl(args: string[]): Promise<RunResult> {
    const unit = args[args.indexOf('-u') + 1]
    const n = Number(args[args.indexOf('-n') + 1]) || 80
    return { code: 0, stdout: (this.services.get(unit)?.log ?? []).slice(-n).join('\n'), stderr: '' }
  }
}
