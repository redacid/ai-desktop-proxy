import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EFFORTS, NO_TUNING, VERBOSITY, type ModelTuning, type SubscriptionId } from '@shared/ipc'
import type { ProxyEnv } from '../proxy-env'
import type { ToolCall } from './bridge'

/**
 * Runs a subscription's own command-line tool headless (Claude Code, Codex CLI, Gemini CLI), one
 * process per request and without its tools, so it answers with the account it is logged in with.
 * Ported from the teachers of the machine-learning project (engine/teachers/providers.py).
 */

export const SUBSCRIPTION_IDS: SubscriptionId[] = ['claude', 'codex', 'gemini']

export const SUBSCRIPTIONS: Record<SubscriptionId, {
  name: string
  program: string
  /** Where the tool keeps its login, pointed at the app's folder for an app login. */
  homeVariable: string
  /** Model names the tool takes besides full ones; Codex lists its own (codex debug models). */
  models: { id: string; name: string }[]
  /** npm package to install it from, when missing. */
  npmPackage: string
}> = {
  claude: {
    name: 'Claude Code',
    program: 'claude',
    homeVariable: 'CLAUDE_CONFIG_DIR',
    models: [
      { id: 'sonnet', name: 'Claude Sonnet (latest)' },
      { id: 'opus', name: 'Claude Opus (latest)' },
      { id: 'haiku', name: 'Claude Haiku (latest)' }
    ],
    npmPackage: '@anthropic-ai/claude-code'
  },
  codex: { name: 'Codex CLI', program: 'codex', homeVariable: 'CODEX_HOME', models: [], npmPackage: '@openai/codex' },
  gemini: {
    name: 'Gemini CLI',
    program: 'gemini',
    homeVariable: 'GEMINI_CLI_HOME',
    models: [
      { id: 'auto', name: 'Auto (Gemini CLI picks Pro or Flash)' },
      { id: 'pro', name: 'Gemini Pro (latest)' },
      { id: 'flash', name: 'Gemini Flash (latest)' },
      { id: 'flash-lite', name: 'Gemini Flash-Lite (latest)' }
    ],
    npmPackage: '@google/gemini-cli'
  }
}

/** With one of these set a tool bills the API instead of the subscription it is logged in with. */
export const API_KEY_VARIABLES = [
  'ADP_ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
  // A tool started from inside a Claude Code session would otherwise think it is nested.
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'
]

const LIMIT_WORDS = ['usage limit', 'rate limit', 'limit reached', 'quota', '429']
const LOGIN_WORDS = ['log in', 'login', 'logged in', 'not authenticated', 'unauthorized', '401', 'auth method',
  'failed to authenticate', 'oauth', 'invalid api key']

export type ChatRole = 'system' | 'developer' | 'user' | 'assistant' | 'tool'
/** An image from a request: media type (image/png…) and base64 data. */
export interface ChatImage { mediaType: string; data: string }

export interface ChatTurn {
  role: ChatRole
  content: string
  /** Images of this turn, in order; the content marks each as "[image N]". */
  images?: ChatImage[]
  /** Functions the assistant called in this turn (OpenAI `tool_calls`). */
  toolCalls?: ToolCall[]
  /** For a `tool` turn: the call it answers. */
  toolCallId?: string
}

export interface Usage { inputTokens: number; outputTokens: number }
export interface Answer { text: string; usage: Usage; finish: 'stop' | 'length' | 'tool_calls'; toolCalls?: ToolCall[] }

export class CliError extends Error {
  constructor(message: string, readonly kind: 'login' | 'limit' | 'missing' | 'timeout' | 'other' = 'other') {
    super(message)
  }
}

/** A conversation as one prompt, for tools that take a single one, and its system prompt. */
export function transcript(messages: ChatTurn[]): { system: string; prompt: string; images: ChatImage[] } {
  const system = messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => m.content).join('\n\n')
  // Earlier function calls and their results are written out too: a new tool process knows only this text.
  const said = (m: ChatTurn): string => [m.content, ...(m.toolCalls ?? []).map((c) => `[called function ${c.name} with ${c.arguments}]`)]
    .filter(Boolean).join('\n')
  const turns = messages.filter((m) => m.role !== 'system' && m.role !== 'developer' && said(m))
  const images = messages.flatMap((m) => m.images ?? [])
  if (turns.length === 1 && turns[0].role === 'user') return { system, prompt: turns[0].content, images }
  const label = { user: 'User', assistant: 'Assistant', tool: 'Function result' } as Record<ChatRole, string>
  const lines = turns.map((m) => `${label[m.role]}: ${said(m)}`)
  lines.push("Write the assistant's next answer only.")
  return { system, prompt: lines.join('\n\n'), images }
}

/** A model name a tool may get on its command line: never an option of its own. */
export const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/

/** Built-in tools of Gemini CLI, all turned off: the API only wants a text answer. */
export const GEMINI_TOOLS = ['read_file', 'read_many_files', 'list_directory', 'glob', 'search_file_content', 'grep',
  'run_shell_command', 'web_fetch', 'google_web_search', 'write_file', 'replace', 'edit', 'save_memory', 'write_todos']

/**
 * Codex features that give the model a tool (shell, images, apps, browsers); turned off so a prompt cannot
 * make it read files from this computer and send them back in the answer.
 */
export const CODEX_DISABLED = ['shell_tool', 'unified_exec', 'view_image', 'apps', 'plugins', 'browser_use', 'computer_use', 'in_app_browser']

/**
 * Told to the model when the caller's functions are offered, with the tool's own working folder. The tool runs read-only in an empty folder and says
 * so in its own instructions; without this the model takes that for the caller's environment and refuses to
 * write files that the caller's own tools (a coding agent's shell or patch tool) could write.
 */
export const bridgeNote = (cwd: string): string => 'The functions of the "client" MCP server belong to the program that sent this request and run in its environment, '
  + 'with its files and permissions. Your own sandbox, working folder and approval settings do not apply to them; '
  + 'what the instructions above say about the environment (folders, sandbox, permissions) describes where they run. '
  + `Your own working folder, ${cwd}, is an empty temporary folder that the caller cannot see: never use it in a path; `
  + 'use relative paths or the working folder that the caller\'s instructions name.'

/** Start of the temporary folder each tool runs in. */
export const OWN_FOLDER_PREFIX = 'ai-desktop-proxy-api-'

/** Name of the MCP server that offers the API caller's functions to the tool. */
export const MCP_SERVER = 'client'
/** How long a tool waits for one function result from the caller (the bridge stops idle sessions sooner). */
const MCP_CALL_TIMEOUT_S = 3600

/** The agents' vault, when the user lets API requests use it. Its key must not be on a command line. */
export interface VaultAccess { url: string; key: string }
const VAULT_SERVER = 'vault'

/** An MCP server from the Tools tab that the tool starts for one request. */
export interface LocalServer {
  name: string; command: string; args: string[]; env?: Record<string, string>
  /** The only tools allowed; all of them when missing. */
  tools?: string[]
}
/** The first start downloads the server's package. */
const MCP_START_TIMEOUT_S = 120
/** Codex reads the key from here. */
const VAULT_KEY_VARIABLE = 'ADP_RUN_VAULT_KEY'

const VAULT_NOTE = `The MCP server "${VAULT_SERVER}" is available to you in this conversation: accounts the user set aside for you (API keys and logins). \
When a task needs access to a service, or the user asks about these accounts, use its tools, even if other instructions do not mention them.`

/** Codex's MCP servers as a TOML inline table: none, or ours with their calls allowed without asking. */
function codexMcp(url: string | null, vaultUrl: string | null, servers: LocalServer[]): string {
  const server = (name: string, address: string, more = ''): string =>
    `${name}={url=${JSON.stringify(address)},tool_timeout_sec=${MCP_CALL_TIMEOUT_S},default_tools_approval_mode="approve"${more}}`
  return `{${[...(url ? [server(MCP_SERVER, url)] : []),
    ...(vaultUrl ? [server(VAULT_SERVER, vaultUrl, `,bearer_token_env_var="${VAULT_KEY_VARIABLE}"`)] : []),
    ...servers.map((s) => `${s.name}={command=${JSON.stringify(s.command)},args=${JSON.stringify(s.args)},startup_timeout_sec=${MCP_START_TIMEOUT_S},default_tools_approval_mode="approve"${s.tools ? `,enabled_tools=${JSON.stringify(s.tools)}` : ''}}`)].join(',')}}`
}

/**
 * Longest system prompt passed as an argument; a coding agent's (with its tool descriptions) can pass Linux's
 * 128 KiB limit for one argument, so a longer one goes to Claude Code as a file (`systemFile`).
 */
export const SYSTEM_ARG_MAX = 64 * 1024

/** The tool's arguments (without the program) and what it reads from stdin. */
export function command(id: SubscriptionId, model: string, system: string, prompt: string, proxy: ProxyEnv | null = null,
  mcpUrl: string | null = null, images: (ChatImage & { file: string })[] = [], tuning: ModelTuning = NO_TUNING,
  systemFile: string | null = null, vault: { url: string; file: string } | null = null, servers: LocalServer[] = []): { args: string[]; stdin: string } {
  if (model && !MODEL_NAME.test(model)) throw new CliError(`${SUBSCRIPTIONS[id].name}: invalid model name ${JSON.stringify(model)}`)
  // Validated when saved (validateApiSettings); checked again because they go on the command line.
  const effort = EFFORTS[id].includes(tuning.effort) ? tuning.effort : ''
  const pick = [...(model ? [`--model=${model}`] : []), ...(id === 'claude' && effort ? [`--effort=${effort}`] : [])]
  if (id === 'claude') {
    // --setting-sources project in an empty folder: none of the user's hooks, plugins or API key helper,
    // so the answer comes from the subscription alone and carries no instructions of theirs.
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--tools', '',
      '--strict-mcp-config', '--no-session-persistence', '--setting-sources', 'project', ...pick]
    // The caller's functions (see bridge.ts): only the MCP servers given here run, and only their tools are allowed.
    // The vault's comes in a file, as it holds the key.
    const open = { ...(mcpUrl ? { [MCP_SERVER]: { type: 'http', url: mcpUrl } } : {}),
      ...Object.fromEntries(servers.map(({ name, tools: _, ...server }) => [name, { type: 'stdio', ...server }])) }
    const configs = [...(Object.keys(open).length ? [JSON.stringify({ mcpServers: open })] : []), ...(vault ? [vault.file] : [])]
    const allowed = [...(mcpUrl ? [`mcp__${MCP_SERVER}`] : []), ...(vault ? [`mcp__${VAULT_SERVER}`] : []), ...servers.flatMap((s) => s.tools ? s.tools.map((t) => `mcp__${s.name}__${t}`) : [`mcp__${s.name}`])]
    if (configs.length) args.push('--mcp-config', ...configs, '--allowedTools', allowed.join(','))
    if (systemFile) args.push('--system-prompt-file', systemFile)
    else if (system) args.push('--system-prompt', system)
    if (!images.length) return { args, stdin: prompt }
    // Images go in as content blocks of one stream-json user message, after the text that refers to them.
    args.push('--input-format', 'stream-json')
    const content = [{ type: 'text', text: prompt },
      ...images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } }))]
    return { args, stdin: `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n` }
  }
  // Codex and Gemini CLI keep their own system prompt: ours goes before the request.
  const stdin = system ? `${system}\n\n${prompt}` : prompt
  if (id === 'codex') {
    return {
      // --ignore-user-config: none of the user's MCP servers, plugins, profiles or base URL.
      args: ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--sandbox', 'read-only',
        ...CODEX_DISABLED.flatMap((f) => ['--disable', f]), '-c', `mcp_servers=${codexMcp(mcpUrl, vault?.url ?? null, servers)}`, 
        // Codex would otherwise begin without a server that is still starting.
        ...(servers.length ? ['-c', `mcp_optional_startup_grace_ms=${MCP_START_TIMEOUT_S * 1000}`] : []),
        '-c', 'web_search="disabled"',
        // Through our proxy's Codex listener, as the app's Codex setting does for the user's own runs.
        ...(proxy ? ['-c', `openai_base_url=${JSON.stringify(proxy.openaiBaseUrl)}`] : []), ...pick,
        ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
        ...(VERBOSITY.includes(tuning.verbosity) ? ['-c', `model_verbosity="${tuning.verbosity}"`] : []),
        // "Fast" in Codex is the priority service tier.
        ...(tuning.fast ? ['-c', 'service_tier="priority"'] : []),
        // Attached to the prompt by Codex itself; its view_image tool (reading any file) stays off.
        ...images.flatMap((i) => ['--image', i.file]), '-'],
      stdin
    }
  }
  return { args: ['--output-format', 'json', '--approval-mode', 'plan', '--extensions', 'none', ...pick, '--prompt', ''], stdin }
}

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The JSON objects a tool printed: one document, or one per line. */
export function jsonEvents(text: string): Json[] {
  try {
    const data: unknown = JSON.parse(text)
    if (isObject(data)) return [data]
    if (Array.isArray(data)) return data.filter(isObject)
  } catch {
    // one per line
  }
  const events: Json[] = []
  for (const line of text.split('\n')) {
    try {
      const data: unknown = JSON.parse(line)
      if (isObject(data)) events.push(data)
    } catch {
      // not JSON: a log line
    }
  }
  if (!events.length && text.includes('{')) {
    // One indented document after some text, as Gemini CLI prints its errors.
    try {
      const data: unknown = JSON.parse(text.slice(text.indexOf('{')))
      if (isObject(data)) events.push(data)
    } catch {
      // nothing readable
    }
  }
  return events
}

export function errorOf(events: Json[]): string {
  for (const event of [...events].reverse()) {
    const error = event.error
    if (isObject(error) && typeof error.message === 'string' && error.message) return error.message
    if (event.type === 'error' && typeof event.message === 'string' && event.message) return event.message
    if (event.type === 'turn.failed' && isObject(error) && typeof error.message === 'string') return error.message
    if (event.is_error && typeof event.result === 'string' && event.result) return event.result
  }
  return ''
}

/** An error the API can report: login and usage-limit problems are told apart from others. */
export function failure(name: string, message: string): CliError {
  const text = message.split(/\s+/).join(' ').trim().slice(-300) || 'no output'
  const lowered = text.toLowerCase()
  if (LIMIT_WORDS.some((w) => lowered.includes(w))) return new CliError(`${name}: ${text}`, 'limit')
  if (LOGIN_WORDS.some((w) => lowered.includes(w))) {
    return new CliError(`${name} is not logged in (${text}); log in to the subscription in the tool itself or on the API tab of AI Desktop Proxy`, 'login')
  }
  return new CliError(`${name}: ${text}`)
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/** The answer in a finished tool's output. */
export function answerOf(id: SubscriptionId, events: Json[]): Answer {
  const name = SUBSCRIPTIONS[id].name
  if (id === 'claude') {
    const result = [...events].reverse().find((e) => e.type === 'result')
    if (!result) throw failure(name, errorOf(events) || 'no answer')
    if (result.is_error) throw failure(name, String(result.result || result.subtype || ''))
    const usage = isObject(result.usage) ? result.usage : {}
    return {
      text: typeof result.result === 'string' ? result.result : '',
      usage: { inputTokens: num(usage.input_tokens), outputTokens: num(usage.output_tokens) },
      finish: result.stop_reason === 'max_tokens' ? 'length' : 'stop'
    }
  }
  if (id === 'codex') {
    // Codex reports reconnecting as errors too: only a failed turn without an answer counts.
    const answers = events.flatMap((e) =>
      e.type === 'item.completed' && isObject(e.item) && e.item.type === 'agent_message' ? [String(e.item.text ?? '')] : [])
    if (!answers.length) throw failure(name, errorOf(events) || 'no answer')
    const done = events.find((e) => e.type === 'turn.completed')
    const usage = done && isObject(done.usage) ? done.usage : {}
    return { text: answers[answers.length - 1], usage: { inputTokens: num(usage.input_tokens), outputTokens: num(usage.output_tokens) }, finish: 'stop' }
  }
  const error = errorOf(events)
  if (error) throw failure(name, error)
  const reply = [...events].reverse().find((e) => 'response' in e)
  if (!reply) throw failure(name, 'no answer')
  return { text: String(reply.response ?? ''), usage: { inputTokens: 0, outputTokens: 0 }, finish: 'stop' }
}

/** Text Claude Code wrote so far, from one line of its stream-json output. */
export function claudeDelta(event: Json): string {
  if (event.type !== 'stream_event' || !isObject(event.event)) return ''
  const inner = event.event
  const delta = isObject(inner.delta) ? inner.delta : {}
  return inner.type === 'content_block_delta' && delta.type === 'text_delta' && typeof delta.text === 'string' ? delta.text : ''
}

/** The environment a tool runs in: no API keys, and the app's login folder for an app login. */
export function toolEnvironment(base: NodeJS.ProcessEnv, id: SubscriptionId, home: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(base)) if (!API_KEY_VARIABLES.includes(k)) env[k] = v
  if (home) env[SUBSCRIPTIONS[id].homeVariable] = home
  return env
}

/**
 * Routes a tool through our proxy, as the app's client settings do for the user's own runs (the tools run without
 * those settings). Claude Code and Gemini CLI take the HTTPS proxy and its CA from the environment; Codex takes a
 * base URL on its command line instead (see `command`).
 */
export function proxyEnvironment(env: NodeJS.ProcessEnv, id: SubscriptionId, proxy: ProxyEnv | null): NodeJS.ProcessEnv {
  if (!proxy || id === 'codex') return env
  const noProxy = (env.NO_PROXY ?? env.no_proxy ?? '').split(',').map((h) => h.trim()).filter(Boolean)
  const hosts = [...new Set([...noProxy, ...proxy.noProxyHosts])].join(',')
  return { ...env, HTTPS_PROXY: proxy.proxyUrl, https_proxy: proxy.proxyUrl, NODE_EXTRA_CA_CERTS: proxy.caFile, NO_PROXY: hosts, no_proxy: hosts }
}

export interface AskOptions {
  program: string
  env: NodeJS.ProcessEnv
  /** Our proxy, when it is up: the request goes through it. */
  proxy?: ProxyEnv | null
  /** The bridge's MCP server with the caller's functions (bridge.ts); Claude Code and Codex only. */
  mcpUrl?: string | null
  /** The agents' vault, for Claude Code and Codex. */
  vault?: VaultAccess | null
  /** MCP servers from the Tools tab, for Claude Code and Codex. */
  servers?: LocalServer[]
  /** The user's rules for every answer; they go before the caller's instructions. */
  rules?: string
  /** Reasoning level and other options from the API tab. */
  tuning?: ModelTuning
  model: string
  messages: ChatTurn[]
  /** Called with each piece of text as it is written (Claude Code), or once with the whole answer. */
  onDelta?: (text: string) => void
  signal?: AbortSignal
  timeoutMs?: number
}

/** Asks one tool once; resolves with its whole answer. */
export async function ask(id: SubscriptionId, o: AskOptions): Promise<Answer> {
  const name = SUBSCRIPTIONS[id].name
  const { system: given, prompt, images } = transcript(o.messages)
  // An empty folder: the tool finds no project files or instructions of its own there (only the request's images).
  const cwd = await fs.mkdtemp(join(tmpdir(), OWN_FOLDER_PREFIX))
  const vault = id === 'gemini' ? null : o.vault ?? null
  const system = [o.rules ? `Rules of the user whose subscription answers this request:\n${o.rules}` : '', given, o.mcpUrl ? bridgeNote(cwd) : '', vault ? VAULT_NOTE : ''].filter(Boolean).join('\n\n')
  try {
    const files = images.map((image, i) => ({ ...image, file: join(cwd, `image-${i + 1}.${image.mediaType.split('/')[1]}`) }))
    if (id === 'codex') await Promise.all(files.map((f) => fs.writeFile(f.file, Buffer.from(f.data, 'base64'))))
    let systemFile: string | null = null
    if (id === 'claude' && Buffer.byteLength(system) > SYSTEM_ARG_MAX) {
      systemFile = join(cwd, 'system-prompt.txt')
      await fs.writeFile(systemFile, system)
    }
    // The servers download from npm and PyPI themselves, without the proxy meant for the tool's own requests.
    const direct = o.proxy && id === 'claude'
      ? { env: { HTTPS_PROXY: o.env.HTTPS_PROXY ?? '', https_proxy: o.env.https_proxy ?? '' } } : {}
    const servers = id === 'gemini' ? [] : (o.servers ?? []).map((s) => ({ ...s, ...direct }))
    const vaultFile = join(cwd, 'vault-mcp.json')
    if (vault && id === 'claude') {
      await fs.writeFile(vaultFile, JSON.stringify({ mcpServers: { [VAULT_SERVER]: { type: 'http', url: vault.url, headers: { Authorization: `Bearer ${vault.key}` } } } }), { mode: 0o600 })
    }
    const { args, stdin } = command(id, o.model, system, prompt, o.proxy ?? null, o.mcpUrl ?? null, files, o.tuning, systemFile, vault && { url: vault.url, file: vaultFile }, servers)
    let env = proxyEnvironment(o.env, id, o.proxy ?? null)
    if (vault && id === 'codex') env = { ...env, [VAULT_KEY_VARIABLE]: vault.key }
    if (servers.length && id === 'claude') env = { ...env, MCP_TIMEOUT: String(MCP_START_TIMEOUT_S * 1000) }
    if ((o.mcpUrl || vault) && id === 'claude') env = { ...env, MCP_TOOL_TIMEOUT: String(MCP_CALL_TIMEOUT_S * 1000) }
    if (id === 'gemini') {
      // System settings override the user's and the workspace's: no built-in tools, MCP servers or extensions.
      const settings = join(cwd, 'gemini-system-settings.json')
      await fs.writeFile(settings, JSON.stringify({ tools: { exclude: GEMINI_TOOLS }, mcpServers: {}, mcp: { allowed: [] } }))
      env = { ...env, GEMINI_CLI_SYSTEM_SETTINGS_PATH: settings }
    }
    const { code, stdout, stderr, streamed } = await new Promise<{ code: number; stdout: string; stderr: string; streamed: boolean }>((resolve, reject) => {
      const child = spawn(o.program, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      let pending = ''
      let streamed = false
      let settled = false
      const finish = (fn: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        o.signal?.removeEventListener('abort', abort)
        fn()
      }
      const kill = (): void => { if (child.exitCode === null) child.kill('SIGKILL') }
      const abort = (): void => { kill(); finish(() => reject(new CliError(`${name}: the request was cancelled`))) }
      const timer = setTimeout(() => {
        kill()
        finish(() => reject(new CliError(`${name} did not answer in ${Math.round((o.timeoutMs ?? 600_000) / 1000)} s`, 'timeout')))
      }, o.timeoutMs ?? 600_000)
      o.signal?.addEventListener('abort', abort)
      if (o.signal?.aborted) abort()
      child.on('error', (err: NodeJS.ErrnoException) => finish(() => reject(err.code === 'ENOENT'
        ? new CliError(`${name} is not installed (${o.program} not found)`, 'missing') : err)))
      child.stdout.on('data', (chunk: Buffer) => {
        const text = chunk.toString()
        stdout += text
        if (id !== 'claude' || !o.onDelta) return
        const lines = (pending + text).split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) {
          try {
            const delta = claudeDelta(JSON.parse(line) as Json)
            if (delta) { streamed = true; o.onDelta(delta) }
          } catch {
            // not a JSON line
          }
        }
      })
      child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-20_000) })
      child.on('close', (code) => finish(() => resolve({ code: code ?? 1, stdout, stderr, streamed })))
      child.stdin.on('error', () => {}) // the tool may exit before reading everything
      child.stdin.end(stdin)
    })
    const events = jsonEvents(stdout)
    if (code !== 0 && !events.some((e) => e.type === 'result' || e.type === 'turn.completed' || 'response' in e)) {
      throw failure(name, errorOf([...events, ...jsonEvents(stderr)]) || stderr || stdout)
    }
    const answer = answerOf(id, events)
    if (!streamed && answer.text) o.onDelta?.(answer.text)
    return answer
  } finally {
    await fs.rm(cwd, { recursive: true, force: true })
  }
}
