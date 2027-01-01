import { createRequire } from 'node:module'

// Public demo data for documentation screenshots. No local client configs or live API calls.
const checkedAt = '2026-12-17T10:00:00Z'
const healthy = (detail) => ({ health: 'ok', detail })
const totals = { requests: 1248, tokensSaved: 3420800, totalInputTokens: 7900000, compressionSavingsUsd: 12.38, cacheSavingsUsd: 46.2, totalInputCostUsd: 95.4 }
export const fixture = {
  status: {
    overall: 'ok', checkedAt,
    proxy: healthy('listening on 127.0.0.1:8877 and :8878 (Codex)'),
    proxyInfo: { port: 8877, codexPort: 8878, failure: null, listening: true, codexListening: true, caExists: true },
    compressor: healthy('healthy; run by this app'),
    compressorInfo: { binary: '/home/demo/.local/bin/headroom', uv: '/home/demo/.local/bin/uv', unit: 'current', active: true, answering: true, managed: 'ours', local: true },
    clients: healthy('routed: Claude Code, Codex'),
    clientList: ['claude-code', 'codex'].map((id) => ({ id, name: id === 'codex' ? 'Codex' : 'Claude Code',
      configPath: id === 'codex' ? '/home/demo/.codex/config.toml' : '/home/demo/.claude/settings.json',
      enabled: true, state: 'applied', detail: `routed through http://127.0.0.1:${id === 'codex' ? '8878/v1' : '8877'}`, checkedAt })),
    stats: { lifetime: totals, session: { ...totals, requests: 86, tokensSaved: 248000, startedAt: checkedAt, lastActivityAt: checkedAt },
      daily: [100, 160, 135, 220, 190, 280, 240, 310, 290, 350, 320, 440, 380, 460].map((v, i) => ({
        day: `2026-12-${String(3 + i).padStart(2, '0')}`, tokensSaved: v * 1000, compressionSavingsUsd: v / 200 })),
      generatedAt: checkedAt, messagesLogged: true,
      recent: ['claude-opus-4-1', 'gpt-5'].map((model, i) => ({ id: `demo-${i}`, timestamp: checkedAt, provider: i ? 'openai' : 'anthropic', model,
        inputTokensOriginal: 24000, inputTokensOptimized: 15800, tokensSaved: 8200, savingsPercent: 34.2,
        transforms: ['tool-output', 'dedup'], cacheReadTokens: 10000, cacheWriteTokens: 0, uncachedInputTokens: 5800 })) }
  },
  settings: {
    proxyPort: 8877, codexPort: 8878, headroomUrl: 'http://127.0.0.1:6767', autoRepair: true, checkIntervalSec: 60, autostart: true,
    headroom: { optimize: true, mode: 'cache', targetRatio: null, ccr: 'retrieve', protectToolResults: '', compressors: [],
      codeAware: false, kompress: true, semanticCache: true, rateLimit: true, rpm: null, tpm: null, budgetUsd: null,
      budgetPeriod: 'daily', http2: true, beacon: true, logMessages: false, extraArgs: '' }
  },
  update: { currentVersion: createRequire(import.meta.url)('../package.json').version, version: null, phase: 'idle', progress: 0, notes: '', error: null,
    checkedAt: Date.parse(checkedAt), autoCheck: true, autoDownload: true }
}
const tool = (id, name, extra = {}) => ({ id, name, installed: true, version: null, latest: null, updateAvailable: false,
  checkedAt, error: null, blocked: null, detail: '', stats: null, ...extra })
fixture.tools = [
  tool('headroom', 'headroom', { version: '0.40.0', latest: '0.40.0', detail: 'Run by this app.', dashboards: ['http://127.0.0.1:6767/dashboard'] }),
  tool('rtk', 'RTK', { version: '1.1.0', latest: '1.1.0', detail: 'App-managed binary. Connect it to each client below.',
    connected: { claude: true, codex: false }, stats: { source: 'rtk gain, this machine',
      facts: [{ label: 'tokens saved', value: '85,630' }, { label: 'average saving', value: '27%' }, { label: 'commands filtered', value: '800' }], daily: [] } }),
  ...['serena', 'markitdown', 'context7', 'codebase-memory'].map((id) => tool(id,
    { serena: 'Serena', markitdown: 'MarkItDown', context7: 'Context7', 'codebase-memory': 'Codebase Memory' }[id], {
      version: { serena: '2.1.0', markitdown: '0.0.1a8', context7: '4.4.4', 'codebase-memory': '0.12.1' }[id],
      connected: { claude: true, codex: id === 'context7' }, foreign: { claude: false, codex: false },
      detail: 'Local MCP server. Restart the client after changing its connection.',
      dashboards: id === 'serena' ? ['http://127.0.0.1:24282/dashboard/'] : [] })),
  tool('ponytail-claude', 'Ponytail · Claude Code', { version: '5.3.3', latest: '5.3.3', enabled: true, detail: 'Enabled. Restart the client after changes.',
    stats: { source: 'Ponytail band ledger, 11 Claude Code sessions on this machine', facts: [
      { label: 'cost', value: '$90.51' }, { label: 'tokens', value: '159.6M' }, { label: 'turns', value: '73' }, { label: 'agent time', value: '3h 55m' }], daily: [] } }),
  tool('ponytail-codex', 'Ponytail · Codex', { version: '5.3.3', latest: '5.3.3', enabled: true, detail: 'Enabled. Restart the client after changes.' }),
  tool('chisle-claude', 'Chisle · Claude Code', { installed: false, latest: '3.8.1', detail: 'Install the official Chisle plugin for this client.' }),
  tool('caveman-claude', 'Caveman · Claude Code', { installed: false, latest: '4.0.1', detail: 'Install the official Caveman plugin for this client.' }),
  tool('ccusage', 'ccusage', { version: '17.1.0', latest: '17.1.0', detail: 'Reads Claude Code and Codex logs on this machine.',
    stats: { source: 'ccusage, Claude Code and Codex logs on this machine, last 14 days', facts: [
      { label: 'cost, 14 days', value: '$184.20' }, { label: 'tokens, 14 days', value: '312M' }, { label: 'cache reads', value: '287M' },
      { label: 'cost, 2026-12-17', value: '$14.75' }],
      daily: [9, 12, 15, 11, 18, 14, 10, 16, 13, 17, 12, 15, 11, 14].map((v, i) => ({ day: `2026-12-${String(3 + i).padStart(2, '0')}`, value: v * 1e6 })) } })
]
const sub = (id, name, extra = {}) => ({ id, name, program: `/home/me/.local/bin/${id}`, version: null, source: 'existing',
  loggedIn: true, account: null, login: null, models: [], install: null, ...extra })
fixture.api = {
  jetbrains: true, jetbrainsError: null, logRequests: true, mcpTools: false, memory: 'off', hardware: { cpus: 8, gpu: null },
  transcription: { enabled: false, engine: 'whisper', model: 'small', device: 'cpu', threads: 0, language: '', voice: '', voicestudio: { url: 'http://127.0.0.1:3900', key: '' } },
  vault: { managed: false, enabled: false, url: '', clientId: '', saved: false, key: '', mcpUrl: '', write: false, autoApprove: false, apiRequests: false,
    accounts: null, error: null, agents: null },
  enabled: true, port: 8879, key: 'adp-demo-key-not-a-real-one', listening: true, error: null,
  baseUrl: 'http://127.0.0.1:8879/v1', docsUrl: 'http://127.0.0.1:8879/docs', active: 1, served: 42, lastError: null,
  sources: { claude: 'app', codex: 'existing', gemini: 'existing' },
  tuning: {
    claude: { model: 'sonnet', effort: 'high', verbosity: '', fast: false },
    codex: { model: '', effort: 'medium', verbosity: 'low', fast: false },
    gemini: { model: '', effort: '', verbosity: '', fast: false }
  },
  subscriptions: [
    sub('claude', 'Claude Code', { version: '2.1.306 (Claude Code)', source: 'app', account: 'Claude Pro',
      models: [{ id: 'claude/sonnet', name: 'Claude Sonnet (latest)' }, { id: 'claude/opus', name: 'Claude Opus (latest)' }, { id: 'claude/haiku', name: 'Claude Haiku (latest)' }] }),
    sub('codex', 'Codex CLI', { version: 'codex-cli 0.163.0', account: 'Logged in using ChatGPT',
      models: [{ id: 'codex/gpt-6.1-terra', name: 'GPT-6.1 Terra' }, { id: 'codex/gpt-6.1-sol', name: 'GPT-6.1 Sol' }, { id: 'codex/gpt-6-luna', name: 'GPT-6 Luna' }] }),
    sub('gemini', 'Gemini CLI', { program: null, loggedIn: false, install: 'npm install --global --prefix /home/me/.local @google/gemini-cli' })
  ]
}

const model = 'claude-opus-5-5'
const request = JSON.stringify({ model, stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'Reply with pong.' }] })
const response = [
  { type: 'message_start', message: { model, usage: { input_tokens: 21 } } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'pong' } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
  { type: 'message_stop' }
].map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join('')
const entry = {
  id: 2, at: checkedAt, method: 'POST', path: '/v1/messages', client: 'claude-cli', model,
  subscription: 'claude', ranModel: model, via: 'direct', stream: true, tools: 0, resumed: false,
  status: 200, ms: 1430, finish: 'end_turn', toolCalls: [], inputTokens: 21, outputTokens: 2,
  request, response, requestChars: request.length, responseChars: response.length
}
const models = JSON.stringify({ data: [{ id: model, type: 'model' }] })
const agent = { ...entry, source: 'claude', client: 'claude-cli', path: '/v1/messages', model: 'claude-opus-5-6', ranModel: 'claude-opus-5-6',
  via: 'headroom', resumed: false, toolCalls: ['Bash'], answerId: null, continues: null }
fixture.rules = { text: '', claude: false, codex: false, api: false,
  files: { claude: { file: '/home/demo/.claude/CLAUDE.md', note: null }, codex: { file: '/home/demo/.codex/AGENTS.md', note: null } } }
fixture.requests = [
  { ...entry, id: '0', source: 'api', answerId: null, continues: null },
  { ...entry, id: '1', source: 'api', answerId: null, continues: null, at: '2026-12-17T09:59:51Z', client: 'ktor-client', method: 'GET', path: '/v1/models',
    model: null, subscription: null, ranModel: null, via: null, stream: false, ms: 82, finish: null,
    inputTokens: null, outputTokens: null, request: '', requestChars: 0, response: models, responseChars: models.length },
  { ...agent, id: '2', at: '2026-12-17T09:59:40Z', ms: 6200, inputTokens: 48210, outputTokens: 512, answerId: 'msg_2', continues: 'msg_1' },
  { ...agent, id: '3', at: '2026-12-17T09:59:31Z', ms: 8400, inputTokens: 47680, outputTokens: 390, answerId: 'msg_1' },
  { ...agent, id: '4', at: '2026-12-17T09:59:12Z', source: 'codex', client: 'codex_cli_rs', method: 'WS', path: '/v1/responses', model: 'gpt-5', ranModel: 'gpt-5',
    ms: 3100, inputTokens: 19122, outputTokens: 65, toolCalls: ['exec'] }
]
