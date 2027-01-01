import { dirname } from 'node:path'
import type { ProxyInfo } from '@shared/ipc'
import { exists } from '../fsutil'
import { loadAuthority } from './ca'
import type { Runner } from './exec'
import { ANTHROPIC_HOST } from './route'
import { ProxyServer, type ProxyServerDeps } from './server'
import { portOwner, PortTakenError, type PortOwner } from './tools'

const HEALTH_MS = 5_000
const LOG_LINES = 200

export interface BuiltinProxyDeps {
  settings: () => { proxyPort: number; codexPort: number; headroomUrl: string }
  /** Our authority's certificate; its key lies next to it. */
  caFile: string
  runner: Runner
  healthy?: (url: string) => Promise<boolean>
  provider?: ProxyServerDeps['provider']
  agents?: ProxyServerDeps['agents']
}

async function answersHealth(url: string): Promise<boolean> {
  try {
    return (await fetch(`${url.replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(2_000) })).ok
  } catch {
    return false
  }
}

/** Runs the built-in proxy; the counterpart of ProxyManager, which runs mitmdump as a service. */
export class BuiltinProxy {
  private server: ProxyServer | null = null
  private timer: NodeJS.Timeout | null = null
  private compressorUp = false
  private lines: string[] = []
  /** Why the last start failed, for the Proxy card. */
  private failure: string | null = null

  constructor(private readonly deps: BuiltinProxyDeps) {}

  private log = (line: string): void => {
    this.lines = [...this.lines, `${new Date().toLocaleTimeString()} ${line}`].slice(-LOG_LINES)
  }

  get running(): boolean { return !!this.server }
  /** Connections clients hold open to us. */
  get connections(): number { return this.server?.connections ?? 0 }

  /** True only when our own server listens on `port`. */
  ownsPort(port: number): boolean {
    return !!this.server?.ports.includes(port)
  }

  private async checkCompressor(): Promise<void> {
    const url = this.deps.settings().headroomUrl
    const up = !!url && (await (this.deps.healthy ?? answersHealth)(url))
    if (up !== this.compressorUp) this.log(`compressor ${url} is ${up ? 'healthy: requests go through it' : 'down: requests go straight to the provider'}`)
    this.compressorUp = up
  }

  /** Starts, or restarts with the current settings. */
  async start(): Promise<void> {
    const { proxyPort, codexPort } = this.deps.settings()
    try {
      const server = new ProxyServer({
        authority: await loadAuthority(dirname(this.deps.caFile), [ANTHROPIC_HOST]),
        compressor: () => (this.compressorUp ? this.deps.settings().headroomUrl : null),
        log: this.log,
        provider: this.deps.provider,
        agents: this.deps.agents
      })
      await this.checkCompressor()
      await this.stop() // as late as possible, so the ports are free only for a moment
      await server.listen(proxyPort, codexPort)
      this.server = server
      this.timer = setInterval(() => void this.checkCompressor(), HEALTH_MS)
      this.failure = null
      this.log(`listening on 127.0.0.1:${proxyPort} and :${codexPort}`)
    } catch (err) {
      const { code, port } = err as NodeJS.ErrnoException & { port?: number }
      const owner = code === 'EADDRINUSE' && port ? await portOwner(port, this.deps.runner) : null
      const error = owner ? new PortTakenError(port!, owner, 'proxy') : (err as Error)
      this.failure = error.message
      this.log(`did not start: ${error.message}`)
      throw error
    }
  }

  async stop(graceMs = 0): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.failure = null
    const server = this.server
    if (!server) return
    this.server = null
    await server.close(graceMs)
    this.log('stopped')
  }

  logs(lines = 80): string {
    return this.lines.slice(-lines).join('\n')
  }

  async info(): Promise<ProxyInfo> {
    const { proxyPort, codexPort } = this.deps.settings()
    const listening = this.ownsPort(proxyPort)
    const codexListening = this.ownsPort(codexPort)
    const [caExists, owner] = await Promise.all([
      exists(this.deps.caFile),
      listening ? Promise.resolve<PortOwner>({ pid: process.pid, name: 'AI Desktop Proxy' }) : portOwner(proxyPort, this.deps.runner)
    ])
    return {
      engine: 'builtin', failure: this.failure, port: proxyPort, codexPort, mitmdump: null, uv: null, unit: 'current',
      active: this.running, listening, codexListening, caExists, owner, ours: listening
    }
  }
}
