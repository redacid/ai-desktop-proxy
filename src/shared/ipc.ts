// Contract between the main process and the UI. Every IPC channel is listed here.

export type Health = 'ok' | 'degraded' | 'down' | 'unknown'

export interface ComponentStatus {
  health: Health
  detail: string
}

/**
 * What a client config looks like relative to our proxy settings.
 * - applied:  every variable we manage is set to our value
 * - absent:   none of them are set (client runs without the proxy)
 * - partial:  some are set, some are missing (someone edited the file)
 * - conflict: a variable we need is set to someone else's value; we never overwrite it
 * - missing:  the client does not appear to be installed
 * - error:    the config could not be read (broken JSON, permissions)
 */
export type ClientState = 'applied' | 'absent' | 'partial' | 'conflict' | 'missing' | 'error'

export interface ClientInfo {
  id: string
  name: string
  configPath: string
  enabled: boolean // what the user wants
  state: ClientState // what the config actually has
  detail: string
  checkedAt: string
}

/** Lifetime / session totals reported by headroom's /stats-history. */
export interface SavingsTotals {
  requests: number
  tokensSaved: number
  totalInputTokens: number
  compressionSavingsUsd: number
  cacheSavingsUsd: number
  totalInputCostUsd: number
}

/** One request from headroom's /transformations/feed, without message bodies. */
export interface RecentRequest {
  id: string
  timestamp: string | null
  provider: string | null
  model: string | null
  inputTokensOriginal: number
  inputTokensOptimized: number
  tokensSaved: number
  savingsPercent: number
  transforms: string[]
  cacheReadTokens: number
  cacheWriteTokens: number
  uncachedInputTokens: number
}

/** Message bodies of one request: as the client sent it, as sent to the provider, and the reply. */
export interface RequestDetail {
  id: string
  /** false when headroom runs without --log-messages, so bodies are not kept */
  logged: boolean
  /** null = request no longer in headroom's recent buffer */
  found: boolean
  original: unknown[] | null
  compressed: unknown[] | null // null when headroom did not keep a separate compressed copy
  response: string | null
}

export interface CompressorStats {
  lifetime: SavingsTotals
  session: (SavingsTotals & { startedAt: string | null; lastActivityAt: string | null }) | null
  daily: { day: string; tokensSaved: number; compressionSavingsUsd: number }[]
  generatedAt: string | null
  /** Newest first. Empty when headroom has no feed endpoint. */
  recent: RecentRequest[]
  /** Whether headroom keeps message bodies (started with --log-messages). null = unknown. */
  messagesLogged: boolean | null
}

/** What serves the proxy ports: mitmdump as a systemd user service, or the app itself. */
export type ProxyEngine = 'mitmproxy' | 'builtin'

export interface ProxyInfo {
  engine: ProxyEngine
  /** Why the built-in proxy did not start. */
  failure: string | null
  port: number
  codexPort: number
  mitmdump: string | null // path, or null when mitmproxy is not installed
  uv: string | null
  /** current = written by this app version; legacy = an older unit (claude-desktop-proxy.service, from before the rename or cdp.sh); outdated = settings or app changed */
  unit: 'missing' | 'legacy' | 'outdated' | 'current'
  active: boolean
  listening: boolean
  codexListening: boolean
  /** Process listening on the port, when it can be identified. */
  owner: { pid: number; name: string } | null
  /** owner is our service's main process */
  ours: boolean
  caExists: boolean
}

export interface CompressorInfo {
  binary: string | null // headroom command, or null when not installed
  uv: string | null
  unit: 'missing' | 'outdated' | 'current'
  active: boolean // our service runs
  answering: boolean // the configured URL answers /health
  /** ours = our service serves it; external = something else (e.g. Headroom Desktop); none = nothing */
  managed: 'ours' | 'external' | 'none'
  local: boolean // URL is on this machine, so it can be run here
}

export type CompressorAction = 'install' | 'setup' | 'start' | 'stop' | 'restart' | 'remove'

export type ToolId = 'headroom' | 'rtk' | 'ponytail-claude' | 'ponytail-codex' | 'chisle-claude' | 'caveman-claude' | 'serena' | 'markitdown' | 'context7' | 'codebase-memory' | 'basic-memory' | 'ccusage'
/** remove = one client's plugin; stop/start/uninstall = the whole tool on this machine. */
export type ToolAction = 'install' | 'update' | 'connect-claude' | 'connect-codex' | 'disconnect-claude' | 'disconnect-codex' | 'remove'
  | 'stop' | 'start' | 'uninstall' | 'dashboard-start' | 'dashboard-stop'

export interface ToolInfo {
  id: ToolId
  name: string
  installed: boolean | null // null = detection failed, not proof of absence
  version: string | null
  latest: string | null
  updateAvailable: boolean
  checkedAt: string | null
  error: string | null
  blocked: string | null
  detail: string
  /** RTK and MCP servers: per-client connection. RTK: whether `rtk init --show` reports its global hooks in place per client (null = unknown). */
  connected?: { claude: boolean | null; codex: boolean | null }
  /** Plugins: whether the client has it enabled (false = installed but disabled). */
  enabled?: boolean
  /** MCP servers: a client has a server of that name the app did not add (shown, never changed). */
  foreign?: { claude: boolean; codex: boolean }
  /** Local web dashboards of the tool that answer right now (Serena runs one per session). */
  dashboards?: string[]
  /** What the tool reports it achieved; null when it reports nothing readable. */
  stats: ToolStats | null
}

export interface ToolStats {
  /** Where the figures come from, e.g. "rtk gain (this machine)" or "published benchmark". */
  source: string
  facts: { label: string; value: string }[]
  /** Tokens saved per day, oldest first (RTK only). */
  daily: { day: string; value: number }[]
}

export interface ToolActionResult {
  ok: boolean
  error?: string
  tools: ToolInfo[]
}

/** Built-in headroom compressors that `--compressor` can select (headroom 0.42). */
export const HEADROOM_COMPRESSORS = [
  'smart_crusher', 'kompress', 'code_aware', 'search', 'log', 'tabular', 'config', 'html', 'image'
] as const

/**
 * Options for the headroom service this app runs; each maps to a `headroom proxy` flag.
 * Defaults equal headroom's own defaults, so a default value adds no flag.
 */
export interface HeadroomOptions {
  /** false = --no-optimize (passthrough, only stats) */
  optimize: boolean
  /** cache = keep earlier turns stable for the provider's prompt cache; token = compress harder */
  mode: 'cache' | 'token'
  /** --target-ratio for text compression, 0.05–0.95; null = headroom decides */
  targetRatio: number | null
  /** retrieve = compressed parts can be fetched back by the model (CCR); lossless = --lossless; off = --no-ccr */
  ccr: 'retrieve' | 'lossless' | 'off'
  /** Tool names whose results are never lossy-compressed (--protect-tool-results), comma separated */
  protectToolResults: string
  /** Enabled compressors (--compressor); empty = all */
  compressors: string[]
  /** --code-aware (AST-based code compression) */
  codeAware: boolean
  /** false = --disable-kompress (no ML text compression, structural only) */
  kompress: boolean
  /** false = --no-cache (semantic cache) */
  semanticCache: boolean
  /** false = --no-rate-limit */
  rateLimit: boolean
  /** --rpm / --tpm; null = headroom default (60 rpm, unlimited tpm) */
  rpm: number | null
  tpm: number | null
  /** --budget in USD per budgetPeriod; null = no budget */
  budgetUsd: number | null
  budgetPeriod: 'hourly' | 'daily' | 'monthly'
  /** false = --no-http2 */
  http2: boolean
  /** headroom's anonymous upload of session summaries to Headroom Labs; false = HEADROOM_BEACON=off */
  beacon: boolean
  /** --log-messages: keep request bodies so recent requests can be inspected */
  logMessages: boolean
  /** More arguments, split like a shell would but never run through one */
  extraArgs: string
}

export interface UserSettings {
  proxyEngine: ProxyEngine
  proxyPort: number
  /** Reverse listener for clients that only take a base URL (Codex). */
  codexPort: number
  headroomUrl: string
  headroom: HeadroomOptions
  autoRepair: boolean
  checkIntervalSec: number
  autostart: boolean
}

export type ProxyAction = 'install' | 'setup' | 'start' | 'stop' | 'restart' | 'remove'

export interface AppStatus {
  overall: Health
  proxy: ComponentStatus
  proxyInfo: ProxyInfo | null
  compressor: ComponentStatus
  compressorInfo: CompressorInfo | null
  clients: ComponentStatus
  clientList: ClientInfo[]
  stats: CompressorStats | null
  checkedAt: string | null
}

/** Result of a user action; `error` is shown in the UI when the action was refused. */
export interface ActionResult {
  ok: boolean
  error?: string
  status: AppStatus
}

/** One step of a manual "Check now", reported while it runs. */
export type CheckStep = 'clients' | 'proxy' | 'compressor' | 'stats'
export interface CheckProgress {
  step: CheckStep
  state: 'running' | 'done' | 'skipped'
  health?: Health
  detail?: string
}

/** A subscription whose command-line tool answers the local API. */
export type SubscriptionId = 'claude' | 'codex' | 'gemini'
/** existing = the tool's own login (~/.claude, ~/.codex, ~/.gemini); app = a separate login the app keeps. */
export type LoginSource = 'existing' | 'app'

/** A login going on through the tool: the link to open and whether it waits for a pasted code. */
export interface LoginFlow {
  state: 'running' | 'done' | 'failed' | 'cancelled'
  url: string | null
  /** The page shows a code to paste back (Claude Code, Gemini CLI); Codex notices by itself. */
  wantsCode: boolean
  checkingCode: boolean
  /** Codex's one-time code to enter on its page. */
  userCode: string | null
  output: string
  error: string | null
}

export interface SubscriptionInfo {
  id: SubscriptionId
  name: string
  /** Program on PATH or in ~/.local/bin; null = not installed. */
  program: string | null
  version: string | null
  source: LoginSource
  /** null = could not tell */
  loggedIn: boolean | null
  account: string | null
  login: LoginFlow | null
  /** Model ids the API accepts for it, e.g. "claude/sonnet"; `efforts`: reasoning levels it takes, when the tool says. */
  models: { id: string; name: string; efforts?: string[] }[]
  /** How to install the tool when it is missing (shown in the confirmation). */
  install: string | null
}

/** How the API runs a subscription's tool; '' (or false) leaves the tool's own default. */
export interface ModelTuning {
  /** Model for requests that name only the subscription ("claude"), without the "claude/" prefix. */
  model: string
  /** Reasoning level: Claude Code --effort, Codex model_reasoning_effort. */
  effort: string
  /** Codex only: how long answers are (model_verbosity). */
  verbosity: string
  /** Codex only: the Fast service tier (faster, uses more of the plan's limits). */
  fast: boolean
}

/** Reasoning levels each tool takes; Codex models each take some of them (SubscriptionInfo.models[].efforts). */
export const EFFORTS: Record<SubscriptionId, string[]> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  gemini: []
}
export const VERBOSITY = ['low', 'medium', 'high']
export const NO_TUNING: ModelTuning = { model: '', effort: '', verbosity: '', fast: false }

export type MemoryAccess = 'off' | 'read' | 'write'

export interface ApiSettings {
  enabled: boolean
  port: number
  sources: Record<SubscriptionId, LoginSource>
  tuning: Record<SubscriptionId, ModelTuning>
  /** Desktop only: agents for JetBrains AI Assistant (~/.jetbrains/acp.json) and AIR that answer through this API. */
  jetbrains: boolean
  /** Keep the latest requests in memory and show them on the API tab (requestlog.ts). */
  logRequests: boolean
  /** The agents that answer API requests get the MCP servers connected on the Tools tab. */
  mcpTools: boolean
  /** With mcpTools: what they may do with the notes in Basic Memory; `write` adds notes and text, and never erases. */
  memory: MemoryAccess
  /**
   * Speech-to-text (POST /v1/audio/transcriptions) and text-to-speech (POST /v1/audio/speech), answered by the
   * local engine (Whisper for speech-to-text, whisper.ts; Piper for text-to-speech, piper.ts) or forwarded to VoiceStudioRed's OpenAI-compatible API.
   * threads 0 = CTranslate2's default (4); language '' = the request's, or detected; otherwise an ISO-639-1 code
   * used for every request.
   */
  transcription: {
    enabled: boolean; engine: AudioEngine; model: WhisperModel; device: WhisperDevice; threads: number; language: string
    /** Local engine: the Piper voice for text-to-speech (e.g. uk_UA-lada-medium); '' = no text-to-speech. */
    voice: string
    /** VoiceStudioRed's address (http://127.0.0.1:3900 on the desktop) and its API key, if it asks for one. */
    voicestudio: { url: string; key: string }
  }
}

export type AudioEngine = 'whisper' | 'voicestudio'

/** Where Whisper runs: the CPU, or an NVIDIA GPU through CUDA (the only GPU CTranslate2 supports). */
export type WhisperDevice = 'cpu' | 'cuda'

/** faster-whisper model names, smallest first. */
export type WhisperModel = 'tiny' | 'base' | 'small' | 'medium' | 'large-v3' | 'large-v3-turbo'

export type RequestBodies = Pick<ApiRequestEntry, 'request' | 'response'>
export type RequestSummary = Omit<ApiRequestEntry, keyof RequestBodies>
/** `available`: the built-in proxy is in use; mitmproxy's traffic cannot be seen. */
export interface AgentLogState { on: boolean; available: boolean }

/** One request in a request log: to the API, or an agent's own seen by the built-in proxy. Bodies are cut to 256 KiB; the *Chars fields give the full size. */
export interface ApiRequestEntry {
  id: string
  source: 'api' | 'claude' | 'codex'
  /** ISO time the request came in. */
  at: string
  method: string
  path: string
  /** The caller's User-Agent. */
  client: string | null
  /** As the request named it. */
  model: string | null
  subscription: SubscriptionId | null
  /** The model the tool ran with (after the API tab's default and the Codex fallback); null when no tool ran. */
  ranModel: string | null
  /** API: whether the tool's own requests went through the proxy or straight to the provider. Agents: headroom or direct. */
  via: 'proxy' | 'headroom' | 'direct' | 'local' | null
  stream: boolean
  /** Functions the caller offered. */
  tools: number
  /** The answer came from a function-calling session already running (function results sent back). */
  resumed: boolean
  /** null while it is being answered. */
  status: number | null
  ms: number | null
  finish: string | null
  /** Names of the functions the answer called. */
  toolCalls: string[]
  /** The provider's id of the answer, and of the earlier answer an agent's request goes on from. */
  answerId: string | null
  continues: string | null
  inputTokens: number | null
  outputTokens: number | null
  request: string
  requestChars: number
  response: string
  responseChars: number
}

export interface ApiState extends ApiSettings {
  /** The server accepts connections on 127.0.0.1:port. */
  listening: boolean
  /** Why it is not listening (port taken, …). */
  error: string | null
  baseUrl: string
  /** Swagger UI page of the API (OpenAPI description at /openapi.json). */
  docsUrl: string
  key: string
  /** Requests being answered right now and since the app started. */
  active: number
  served: number
  lastError: string | null
  subscriptions: SubscriptionInfo[]
  /** Why the JetBrains agents could not be written or removed. */
  jetbrainsError: string | null
  /** For the Audio transcription card: this computer's logical CPUs and its NVIDIA GPU, if nvidia-smi finds one. */
  hardware: { cpus: number; gpu: string | null }
  vault: VaultState
}

/** The agents' vault (main/subscriptions/vault.ts): logins agents use through MCP without seeing the secrets. */
export interface VaultState {
  /** Set by the container's environment, so not editable on the API tab. */
  managed: boolean
  enabled: boolean
  url: string
  clientId: string
  /** The client secret and master password are stored (they never come back to the window). */
  saved: boolean
  /** Bearer key for mcpUrl; '' until the vault is set up. */
  key: string
  mcpUrl: string
  /** Agents may add and change entries. */
  write: boolean
  /** ... also what would otherwise wait for the user's approval. */
  autoApprove: boolean
  /** The agents that answer API requests get the vault too. */
  apiRequests: boolean
  /** Entries found at the last reading; null before one or after a failure. */
  accounts: number | null
  error: string | null
  /** Whether the agents beside the app (on this computer, or in the container) have the vault's MCP server. */
  agents: Record<VaultAgent, VaultAgentState> | null
}

export type VaultAgent = 'claude' | 'codex'
/**
 * `missing`: the agent is not installed; `stale`: our entry has an old address or key; `by-hand`: a working entry the
 * app did not make; `foreign`: another server named "vault"; `unreadable`: its config does not parse.
 */
export type VaultAgentState = 'missing' | 'off' | 'on' | 'stale' | 'by-hand' | 'foreign' | 'unreadable'

/** Rules for every project (integrations/rules.ts), and who gets them. */
export interface RulesSettings { text: string; claude: boolean; codex: boolean; api: boolean }
export interface RulesState extends RulesSettings {
  /** Each client's file, with what is wrong with it. */
  files: Record<'claude' | 'codex', { file: string; note: string | null }>
}
export interface RulesResult { ok: boolean; error?: string; state: RulesState }

export const IPC = {
  getUpdate: 'update:get',
  updateAction: 'update:action',
  updatePreferences: 'update:preferences',
  updateChanged: 'update:changed',
  getStatus: 'status:get',
  refreshStatus: 'status:refresh',
  statusChanged: 'status:changed',
  checkProgress: 'status:check-progress',
  setClientEnabled: 'client:set-enabled',
  proxyAction: 'proxy:action',
  proxyLogs: 'proxy:logs',
  installLog: 'proxy:install-log',
  compressorAction: 'compressor:action',
  compressorLogs: 'compressor:logs',
  requestDetail: 'compressor:request-detail',
  getSettings: 'settings:get',
  saveSettings: 'settings:save',
  getTools: 'tools:get',
  checkTools: 'tools:check',
  toolAction: 'tools:action',
  toolsChanged: 'tools:changed',
  getApi: 'api:get',
  saveApi: 'api:save',
  apiAction: 'api:action',
  apiChanged: 'api:changed',
  apiRequests: 'api:requests',
  requestBodies: 'requests:bodies',
  agentLog: 'requests:agents',
  getRules: 'rules:get',
  saveRules: 'rules:save',
  /** Server build only (web interface): a confirmation the main process waits for, and its answer. */
  confirmRequest: 'confirm:request',
  confirmAnswer: 'confirm:answer'
} as const

/** What the API tab can ask for. */
export type ApiAction =
  | { action: 'regenerate-key' }
  | { action: 'login' | 'cancel-login' | 'logout' | 'install'; provider: SubscriptionId }
  | { action: 'send-code'; provider: SubscriptionId; code: string }
  | { action: 'vault-save'; url: string; clientId: string; clientSecret: string; password: string }
  | { action: 'vault-connect' | 'vault-disconnect'; agent: VaultAgent }
  | { action: 'vault-write'; on: boolean; autoApprove?: boolean }
  | { action: 'vault-api'; on: boolean }
  | { action: 'vault-on' | 'vault-off' | 'vault-check' | 'vault-remove' }

/** A question the server build asks in the browser where the desktop shows a native dialog. */
export interface ConfirmRequest {
  id: string
  message: string
  detail: string
  /** Label of the OK button. */
  ok: string
}

export interface Api {
  /** `desktop`: the Electron window; `server`: the web interface of the container build (no clients, tools or tray). */
  readonly platform: 'desktop' | 'server'
  /** Server build: questions to show; `null` closes one answered elsewhere. Never fires on the desktop. */
  onConfirm(listener: (request: ConfirmRequest | null, id: string) => void): () => void
  answerConfirm(id: string, ok: boolean): Promise<void>
  getUpdate(): Promise<AppUpdateState>
  updateAction(action: 'check' | 'download' | 'install'): Promise<AppUpdateState>
  updatePreferences(preferences: UpdatePreferences): Promise<AppUpdateState>
  onUpdate(listener: (state: AppUpdateState) => void): () => void
  getStatus(): Promise<AppStatus>
  refreshStatus(): Promise<AppStatus>
  setClientEnabled(id: string, enabled: boolean): Promise<ActionResult>
  proxyAction(action: ProxyAction): Promise<ActionResult>
  proxyLogs(): Promise<string>
  compressorAction(action: CompressorAction): Promise<ActionResult>
  compressorLogs(): Promise<string>
  requestDetail(id: string): Promise<RequestDetail>
  getSettings(): Promise<UserSettings>
  saveSettings(settings: UserSettings): Promise<ActionResult>
  getTools(): Promise<ToolInfo[]>
  checkTools(): Promise<ToolInfo[]>
  getRules(): Promise<RulesState>
  saveRules(rules: RulesSettings): Promise<RulesResult>
  toolAction(id: ToolId, action: ToolAction): Promise<ToolActionResult>
  onTools(listener: (tools: ToolInfo[]) => void): () => void
  onStatus(listener: (status: AppStatus) => void): () => void
  onCheckProgress(listener: (progress: CheckProgress) => void): () => void
  onInstallLog(listener: (line: string) => void): () => void
  getApi(): Promise<ApiState>
  saveApi(settings: ApiSettings): Promise<{ ok: boolean; error?: string; state: ApiState }>
  apiAction(action: ApiAction): Promise<{ ok: boolean; error?: string; state: ApiState }>
  onApi(listener: (state: ApiState) => void): () => void
  /** The request log, newest first; empty while it is off. */
  /** Both logs, newest first, without the bodies: an agent's are large and the tab asks every 2 s. */
  apiRequests(): Promise<RequestSummary[]>
  requestBodies(id: string): Promise<RequestBodies | null>
  /** The log of the agents' own requests; `on` turns it on or off. */
  agentLog(on?: boolean): Promise<AgentLogState>
}

export interface UpdatePreferences { autoCheck: boolean; autoDownload: boolean }
export interface AppUpdateState extends UpdatePreferences {
  currentVersion: string
  version: string | null
  phase: 'disabled' | 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'installing' | 'error'
  progress: number
  notes: string
  error: string | null
  checkedAt: number | null
}
