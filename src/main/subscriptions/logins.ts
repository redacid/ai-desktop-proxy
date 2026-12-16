import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LoginFlow, LoginSource, SubscriptionId, SubscriptionInfo } from '@shared/ipc'
import { writeJsonAtomic } from '../fsutil'
import { which } from '../proxy/tools'
import { SUBSCRIPTION_IDS, SUBSCRIPTIONS, toolEnvironment } from './cli'

/**
 * Logins of the subscription tools. Each subscription uses either the tool's own login (what the
 * user's `claude`, `codex` or `gemini` uses) or one the app keeps in its folder
 * (<userData>/subscriptions/<id>), logged in from the API tab through a link:
 * - Claude Code (claude auth login): the page shows a code, which is pasted back to the tool.
 * - Codex CLI (codex login --device-auth): the page asks for a one-time code the tool printed, and the
 *   tool notices by itself when the user confirmed it.
 * - Gemini CLI (interactive, with NO_BROWSER): like Claude Code, but it only asks in a terminal, so it
 *   runs in a pseudo-terminal (Python's pty module) and is stopped once it has saved its credentials.
 * The app never logs the tool's own login in or out.
 */

const LOGIN_TIMEOUT_MS = 15 * 60_000
const OUTPUT_LIMIT = 4000
// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g
const URL_RE = /https:\/\/[^\s"'<>]+/g
const DEVICE_CODE = /\b[A-Z0-9]{4,5}-[A-Z0-9]{4,5}\b/g
/** A tool asking for a code, at the end of what it printed ("Paste code here if prompted > "). */
const CODE_PROMPT = /code[^\n]*[:>]\s*$/i
/** Runs argv in a pseudo-terminal, copying stdin and stdout; Python 3 is a prerequisite of the app. */
const PTY_WRAPPER = 'import pty, sys; sys.exit(pty.spawn(sys.argv[1:]) >> 8)'
const GEMINI_AUTH = 'oauth-personal'

/** Terminal output without colours and cursor moves. */
export function clean(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(ESCAPES, '').replace(/\r\n/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, (c) => (c === '\r' ? '\n' : ''))
}

export interface CommandResult { code: number; stdout: string; stderr: string }
export type EnvRunner = (program: string, args: string[], env: NodeJS.ProcessEnv) => Promise<CommandResult>
export type Spawner = (program: string, args: string[], env: NodeJS.ProcessEnv, cwd: string) => ChildProcess

const runWithEnv: EnvRunner = async (program, args, env) => {
  const cwd = await fs.mkdtemp(join(tmpdir(), 'ai-desktop-proxy-tool-'))
  try {
    return await new Promise((resolve) => {
      execFile(program, args, { env, cwd, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 127) : 0
        resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && code === 127 ? err.message : '')) })
      })
    })
  } finally {
    await fs.rm(cwd, { recursive: true, force: true })
  }
}

const spawnTool: Spawner = (program, args, env, cwd) =>
  spawn(program, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true })

class Login {
  output = ''
  state: LoginFlow['state'] = 'running'
  error: string | null = null
  codeSent = false
  readonly started = Date.now()
  constructor(readonly id: SubscriptionId, readonly process: ChildProcess) {}

  get url(): string | null {
    // The link the tool printed last (Gemini CLI prints a new one after a wrong code).
    const found = this.output.match(URL_RE)
    return found ? found[found.length - 1].replace(/[.,)]+$/, '') : null
  }

  get userCode(): string | null {
    if (this.id !== 'codex') return null
    const found = this.output.match(DEVICE_CODE)
    return found ? found[found.length - 1] : null
  }

  get wantsCode(): boolean {
    return this.id !== 'codex' && this.state === 'running' && this.url !== null && !this.codeSent
  }

  flow(): LoginFlow {
    return {
      state: this.state,
      url: this.url,
      wantsCode: this.wantsCode,
      checkingCode: this.codeSent && this.state === 'running',
      userCode: this.userCode,
      output: this.output.slice(-OUTPUT_LIMIT),
      error: this.error
    }
  }
}

export interface LoginDeps {
  /** Folder for the app's logins (<userData>/subscriptions). */
  root: string
  home: string
  env?: NodeJS.ProcessEnv
  find?: (program: string) => Promise<string | null>
  run?: EnvRunner
  spawn?: Spawner
  python?: string
}

export class Subscriptions {
  private readonly logins = new Map<SubscriptionId, Login>()
  private readonly versions = new Map<string, string | null>()
  private readonly codexModels = new Map<string, { id: string; name: string; efforts?: string[] }[]>()
  private readonly env: NodeJS.ProcessEnv
  private readonly find: (program: string) => Promise<string | null>
  private readonly run: EnvRunner
  private readonly spawn: Spawner
  /** Called whenever a login moves on, so the UI follows it; finished = the login state may have changed. */
  onChange: (finished?: boolean) => void = () => {}

  constructor(private readonly deps: LoginDeps) {
    this.env = deps.env ?? process.env
    this.find = deps.find ?? ((p) => which(p, [join(deps.home, '.local', 'bin'), join(deps.home, '.npm-global', 'bin')]))
    this.run = deps.run ?? runWithEnv
    this.spawn = deps.spawn ?? spawnTool
  }

  /** The app's login folder of a tool. */
  folder(id: SubscriptionId): string {
    return join(this.deps.root, id)
  }

  claudeConfigDir(source: LoginSource): string {
    return source === 'app' ? this.folder('claude') : this.env.CLAUDE_CONFIG_DIR || join(this.deps.home, '.claude')
  }

  /** The environment a tool runs in for the chosen login. */
  async environment(id: SubscriptionId, source: LoginSource): Promise<NodeJS.ProcessEnv> {
    if (source === 'existing') return toolEnvironment(this.env, id, null)
    await fs.mkdir(this.folder(id), { recursive: true, mode: 0o700 })
    return toolEnvironment(this.env, id, this.folder(id))
  }

  program(id: SubscriptionId): Promise<string | null> {
    return this.find(SUBSCRIPTIONS[id].program)
  }

  async info(id: SubscriptionId, source: LoginSource): Promise<SubscriptionInfo> {
    const program = await this.program(id)
    const info: SubscriptionInfo = {
      id, name: SUBSCRIPTIONS[id].name, program, version: null, source, loggedIn: null, account: null,
      login: this.logins.get(id)?.flow() ?? null, models: [], install: null
    }
    if (!program) {
      info.loggedIn = false
      info.install = `npm install --global --prefix ${join(this.deps.home, '.local')} ${SUBSCRIPTIONS[id].npmPackage}`
      return info
    }
    const env = await this.environment(id, source)
    if (!this.versions.has(program)) {
      const done = await this.run(program, ['--version'], env)
      this.versions.set(program, done.code === 0 ? done.stdout.trim().split('\n')[0] || null : null)
    }
    info.version = this.versions.get(program) ?? null
    const [loggedIn, account] = await this.loginStatus(id, program, env, source)
    info.loggedIn = loggedIn
    info.account = account
    info.models = (id === 'codex' ? await this.listCodexModels(program, env) : SUBSCRIPTIONS[id].models)
      .map((m: { id: string; name: string; efforts?: string[] }) => ({ id: `${id}/${m.id}`, name: m.name, ...(m.efforts ? { efforts: m.efforts } : {}) }))
    return info
  }

  all(sources: Record<SubscriptionId, LoginSource>): Promise<SubscriptionInfo[]> {
    return Promise.all(SUBSCRIPTION_IDS.map((id) => this.info(id, sources[id])))
  }

  private async loginStatus(id: SubscriptionId, program: string, env: NodeJS.ProcessEnv, source: LoginSource): Promise<[boolean | null, string | null]> {
    if (id === 'claude') {
      const done = await this.run(program, ['auth', 'status', '--json'], env)
      try {
        const data = JSON.parse(done.stdout) as { loggedIn?: boolean; email?: string; subscriptionType?: string; authMethod?: string; apiKeySource?: string }
        // An API key (or an apiKeyHelper) also counts as logged in for Claude Code, but bills the API, not a
        // subscription; the API runs it without the user's settings, so only a claude.ai login answers.
        const subscription = !!data.loggedIn && (data.authMethod === 'claude.ai' || !!data.subscriptionType)
        if (data.loggedIn && !subscription) return [false, `API key${data.apiKeySource ? ` (${data.apiKeySource})` : ''}, not a subscription`]
        return [subscription, subscription ? data.email || data.subscriptionType || null : null]
      } catch {
        return [null, null]
      }
    }
    if (id === 'codex') {
      const done = await this.run(program, ['login', 'status'], env)
      const lines = clean(done.stdout + done.stderr).split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('WARNING'))
      return [done.code === 0, done.code === 0 ? lines[lines.length - 1] ?? null : null]
    }
    const dir = join(source === 'app' ? this.folder(id) : this.deps.home, '.gemini')
    try {
      await fs.access(join(dir, 'oauth_creds.json'))
    } catch {
      return [false, null]
    }
    try {
      const accounts = JSON.parse(await fs.readFile(join(dir, 'google_accounts.json'), 'utf8')) as { active?: string }
      return [true, accounts.active ?? null]
    } catch {
      return [true, null]
    }
  }

  /** Codex CLI's model catalog (codex debug models): the account's when it is logged in, else the one it ships with. */
  private async listCodexModels(program: string, env: NodeJS.ProcessEnv): Promise<{ id: string; name: string; efforts?: string[] }[]> {
    const key = `${program}|${env.CODEX_HOME ?? ''}`
    const cached = this.codexModels.get(key)
    if (cached?.length) return cached
    const models = parseCodexModels((await this.run(program, ['debug', 'models'], env)).stdout)
    this.codexModels.set(key, models)
    return models
  }

  flow(id: SubscriptionId): LoginFlow | null {
    return this.logins.get(id)?.flow() ?? null
  }

  /** Starts logging a tool in with the app's login; a login of it still going is stopped first. */
  async login(id: SubscriptionId): Promise<void> {
    const program = await this.program(id)
    if (!program) throw new Error(`${SUBSCRIPTIONS[id].name} is not installed`)
    this.cancel(id)
    const env = { ...(await this.environment(id, 'app')), NO_BROWSER: 'true', BROWSER: 'true', TERM: 'dumb' }
    if (id === 'gemini') await this.geminiSettings()
    const args = { claude: ['auth', 'login', '--claudeai'], codex: ['login', '--device-auth'], gemini: ['--skip-trust'] }[id]
    const cwd = await fs.mkdtemp(join(tmpdir(), 'ai-desktop-proxy-login-'))
    const child = id === 'gemini'
      ? this.spawn(this.deps.python ?? 'python3', ['-c', PTY_WRAPPER, program, ...args], { ...env, TERM: 'xterm-256color' }, cwd)
      : this.spawn(program, args, env, cwd)
    const login = new Login(id, child)
    this.logins.set(id, login)
    void this.follow(login, cwd)
  }

  sendCode(id: SubscriptionId, code: string): void {
    const login = this.logins.get(id)
    if (!login?.wantsCode) throw new Error(`${SUBSCRIPTIONS[id].name} is not waiting for a code`)
    const text = code.trim()
    if (!text) throw new Error('Paste the code the page showed')
    login.process.stdin?.write(text + (id === 'gemini' ? '\r' : '\n'))
    login.codeSent = true
    this.onChange()
  }

  cancel(id: SubscriptionId): void {
    const login = this.logins.get(id)
    if (login?.state === 'running') {
      login.state = 'cancelled'
      stop(login.process)
      this.onChange()
    }
  }

  /** Logs the app's login of a tool out; the tool's own login is never touched. */
  async logout(id: SubscriptionId): Promise<void> {
    this.cancel(id)
    this.logins.delete(id)
    if (id === 'gemini') {
      for (const name of ['oauth_creds.json', 'google_accounts.json']) {
        await fs.rm(join(this.folder(id), '.gemini', name), { force: true })
      }
      return
    }
    const program = await this.program(id)
    if (program) await this.run(program, id === 'claude' ? ['auth', 'logout'] : ['logout'], await this.environment(id, 'app'))
  }

  /** Gemini CLI asks how to log in unless its settings say so: a Google account. Only in the app's folder. */
  private async geminiSettings(): Promise<void> {
    const file = join(this.folder('gemini'), '.gemini', 'settings.json')
    await fs.mkdir(join(this.folder('gemini'), '.gemini'), { recursive: true, mode: 0o700 })
    let settings: Record<string, unknown> = {}
    try {
      settings = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>
    } catch {
      // new
    }
    const security = (settings.security ?? {}) as Record<string, unknown>
    const auth = (security.auth ?? {}) as Record<string, unknown>
    if (auth.selectedType === GEMINI_AUTH) return
    await writeJsonAtomic(file, { ...settings, security: { ...security, auth: { ...auth, selectedType: GEMINI_AUTH } } })
  }

  /** Reads the tool's output until it is done, failed, stopped or timed out. */
  private async follow(login: Login, cwd: string): Promise<void> {
    const credentials = join(this.folder('gemini'), '.gemini', 'oauth_creds.json')
    const mtime = async (): Promise<number> => (await fs.stat(credentials).catch(() => null))?.mtimeMs ?? 0
    const before = login.id === 'gemini' ? await mtime() : 0
    const lastLine = (): string => login.output.split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? ''
    const onData = (chunk: Buffer): void => {
      login.output = (login.output + clean(chunk.toString())).slice(-4 * OUTPUT_LIMIT)
      // Asked again after a code was sent: the code was wrong.
      if (login.codeSent && CODE_PROMPT.test(login.output)) login.codeSent = false
      this.onChange()
    }
    login.process.stdout?.on('data', onData)
    login.process.stderr?.on('data', onData)
    login.process.stdin?.on('error', () => {})
    const timer = setInterval(() => {
      void (async () => {
        if (login.state !== 'running') return
        if (Date.now() - login.started > LOGIN_TIMEOUT_MS) {
          login.state = 'failed'
          login.error = 'The login was not finished in time'
          stop(login.process)
        } else if (login.id === 'gemini' && (await mtime()) > before) {
          login.state = 'done' // saved: the rest is Gemini CLI's chat
          stop(login.process)
        } else return
        this.onChange()
      })()
    }, 1000)
    await new Promise<void>((resolve) => {
      login.process.on('error', (err) => {
        if (login.state === 'running') { login.state = 'failed'; login.error = err.message }
        resolve()
      })
      login.process.on('close', (code) => {
        if (login.state === 'running') {
          if (login.id === 'gemini' || code !== 0) {
            login.state = 'failed'
            login.error = lastLine() || 'The tool stopped'
          } else {
            login.state = 'done'
          }
        }
        resolve()
      })
    })
    clearInterval(timer)
    await fs.rm(cwd, { recursive: true, force: true })
    this.versions.clear()
    this.codexModels.clear()
    this.onChange(true)
  }

  /** Stops every login going on (the app is quitting). */
  stopAll(): void {
    for (const id of this.logins.keys()) this.cancel(id)
  }
}

function stop(child: ChildProcess): void {
  if (child.exitCode !== null || child.pid === undefined) return
  try {
    process.kill(-child.pid, 'SIGKILL') // the whole group: the pty wrapper and the tool under it
  } catch {
    child.kill('SIGKILL')
  }
}

/** Models from `codex debug models`, only the ones it lists itself, in its order. */
export function parseCodexModels(stdout: string): { id: string; name: string; efforts?: string[] }[] {
  try {
    const catalog = JSON.parse(stdout) as { models?: { slug?: string; display_name?: string; visibility?: string; priority?: number
      supported_reasoning_levels?: { effort?: unknown }[] }[] }
    return (catalog.models ?? [])
      .filter((m) => m.visibility === 'list' && m.slug)
      .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
      .map((m) => {
        const efforts = (m.supported_reasoning_levels ?? []).map((l) => l.effort).filter((e): e is string => typeof e === 'string')
        return { id: m.slug!, name: m.display_name || m.slug!, ...(efforts.length ? { efforts } : {}) }
      })
  } catch {
    return []
  }
}
