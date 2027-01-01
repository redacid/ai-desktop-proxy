import { AppUpdates, useAppUpdates } from './AppUpdates'
import { useEffect, useRef, useState } from 'react'
import type {
  AppStatus,
  ClientInfo,
  ComponentStatus,
  CompressorAction,
  CompressorInfo,
  CompressorStats,
  ProxyAction,
  ProxyInfo,
  ToolInfo,
  UserSettings
} from '@shared/ipc'
import { CheckNow } from './CheckNow'
import { Flow } from './Flow'
import { clientKey, clientTools, flowState, PROVIDER_HOSTS, ROUTE_LABEL } from './routes'
import { HeadroomSettings } from './HeadroomSettings'
import { RecentRequests } from './RecentRequests'
import { Api } from './Api'
import { RequestLog } from './RequestLog'
import { Rules } from './Rules'
import { Tools } from './Tools'
import { ConfirmDialog } from './ConfirmDialog'

const int = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 })
const usd = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })

const stateLabel: Record<ClientInfo['state'], string> = {
  applied: 'routed',
  absent: 'direct',
  partial: 'partly set',
  conflict: 'conflict',
  missing: 'not installed',
  error: 'error'
}

function Card({ title, status, children }: {
  title: string
  status: ComponentStatus
  children?: React.ReactNode
}): React.JSX.Element {
  return (
    <section className="card">
      <header>
        <span className={`dot ${status.health}`} />
        <h2>{title}</h2>
      </header>
      <p className="health">{status.health}</p>
      <p className="detail">{status.detail}</p>
      {children}
    </section>
  )
}

/** One card per client app: its routing switch and which token-saving tools are active in it. */
function Client({ client, tools, busy, onToggle }: {
  client: ClientInfo
  tools: ToolInfo[]
  busy: boolean
  onToggle: (enabled: boolean) => void
}): React.JSX.Element {
  const ok = !client.enabled || client.state === 'applied'
  const health = client.state === 'missing' ? 'unknown' : !client.enabled ? 'unknown'
    : client.state === 'applied' ? 'ok' : client.state === 'error' || client.state === 'conflict' ? 'down' : 'degraded'
  const key = clientKey(client.id)
  const chips = key && window.api.platform === 'desktop' ? clientTools(tools, key) : []
  return (
    <section className="card client-card">
      <header>
        <span className={`dot ${health}`} />
        <h2>{client.name}</h2>
        <span className={`badge ${ok ? '' : 'warn'}`}>{stateLabel[client.state]}</span>
        {/* In the server build the API decides: its tools go through the proxy whenever it runs. */}
        {window.api.platform === 'desktop' && <label className="switch" title={client.enabled ? 'Stop routing' : 'Route through the proxy'}>
          <input
            type="checkbox"
            checked={client.enabled}
            disabled={busy || client.state === 'missing'}
            onChange={(e) => onToggle(e.target.checked)}
          />
          <span />
        </label>}
      </header>
      <p className="detail">{client.detail}</p>
      <p className="path">{client.configPath}</p>
      {client.state !== 'missing' && chips.length > 0 && (
        <ul className="tool-chips" aria-label={`Tools in ${client.name}`}>
          {chips.map((c) => (
            <li key={c.name} className={c.active ? 'on' : c.active === false ? 'off' : 'unknown'} title={c.title}>{c.name}</li>
          ))}
        </ul>
      )}
    </section>
  )
}

type Action = ProxyAction | CompressorAction
type ButtonSpec = { action: Action; label: string; primary?: boolean }

function proxyButtons(info: ProxyInfo): ButtonSpec[] {
  if (info.engine === 'builtin') {
    return info.active ? [{ action: 'restart', label: 'Restart' }, { action: 'stop', label: 'Stop' }] : [{ action: 'start', label: 'Start', primary: true }]
  }
  if (!info.mitmdump) return [{ action: 'install', label: 'Install mitmproxy', primary: true }]
  if (info.unit === 'missing') return [{ action: 'setup', label: 'Set up & start', primary: true }]
  const buttons: ButtonSpec[] = []
  if (info.unit === 'legacy' || info.unit === 'outdated') buttons.push({ action: 'setup', label: 'Apply', primary: true })
  if (info.listening) buttons.push({ action: 'restart', label: 'Restart' }, { action: 'stop', label: 'Stop' })
  else buttons.push({ action: 'start', label: 'Start', primary: !buttons.length })
  buttons.push({ action: 'remove', label: 'Remove' })
  return buttons
}

function compressorButtons(info: CompressorInfo): ButtonSpec[] {
  if (!info.local || info.managed === 'external') return []
  if (!info.binary) return [{ action: 'install', label: 'Install headroom', primary: true }]
  if (info.unit === 'missing') return [{ action: 'setup', label: 'Set up & start', primary: true }]
  const buttons: ButtonSpec[] = []
  if (info.unit === 'outdated') buttons.push({ action: 'setup', label: 'Apply', primary: true })
  if (info.active) buttons.push({ action: 'restart', label: 'Restart' }, { action: 'stop', label: 'Stop' })
  else buttons.push({ action: 'start', label: 'Start', primary: !buttons.length })
  buttons.push({ action: 'remove', label: 'Remove' })
  return buttons
}

function ServiceControls({ buttons, showLogs, loadLogs, busy, onAction, note }: {
  buttons: ButtonSpec[]
  showLogs: boolean
  loadLogs: () => Promise<string>
  busy: Action | null
  onAction: (action: Action) => void
  note?: string | null
}): React.JSX.Element {
  const [logs, setLogs] = useState<string | null>(null)
  async function toggleLogs(): Promise<void> {
    setLogs(logs === null ? await loadLogs() : null)
  }
  return (
    <>
      {note && <p className="note">{note}</p>}
      {(buttons.length > 0 || showLogs) && (
        <div className="actions">
          {buttons.map((b) => (
            <button key={b.action} className={b.primary ? 'primary' : ''} disabled={busy !== null} onClick={() => onAction(b.action)}>
              {busy === b.action ? '…' : b.label}
            </button>
          ))}
          {showLogs && (
            <button className="link" onClick={() => void toggleLogs()}>{logs === null ? 'Logs' : 'Hide logs'}</button>
          )}
        </div>
      )}
      {logs !== null && <pre className="log">{logs || 'no log lines'}</pre>}
    </>
  )
}

function SettingsPanel({ onSaved, headroomExternal }: {
  onSaved: (s: AppStatus) => void
  headroomExternal: boolean
}): React.JSX.Element {
  const [form, setForm] = useState<UserSettings | null>(null)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    void window.api.getSettings().then(setForm)
  }, [])
  if (!form) return <section className="card settings">Loading…</section>

  const set = <K extends keyof UserSettings>(key: K, value: UserSettings[K]): void => setForm({ ...form, [key]: value })

  async function save(e: React.FormEvent): Promise<void> {
    e.preventDefault()
    if (!form) return
    setSaving(true)
    setMessage(null)
    try {
      const result = await window.api.saveSettings(form)
      onSaved(result.status)
      setMessage(result.ok ? { ok: true, text: 'Saved.' } : { ok: false, text: result.error ?? 'not saved' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="card settings" onSubmit={(e) => void save(e)}>
      <header>
        <h2>Settings</h2>
      </header>
      <label>
        <span>Proxy</span>
        <select value={form.proxyEngine} onChange={(e) => set('proxyEngine', e.target.value as UserSettings['proxyEngine'])}>
          <option value="mitmproxy">mitmproxy, a separate service</option>
          <option value="builtin">Built in (new)</option>
        </select>
        <small>{form.proxyEngine === 'builtin'
          ? `Runs inside this app and needs nothing installed. ${window.api.platform === 'desktop' ? 'It works only while the app is open, so turn on Start at login as well.' : ''}`
          : 'Keeps working when the app is closed.'}</small>
      </label>
      <label>
        <span>Proxy port</span>
        <input type="number" min={1024} max={65535} value={form.proxyPort} onChange={(e) => set('proxyPort', Number(e.target.value))} />
        <small>The proxy listens on 127.0.0.1 at this port. Changing it restarts the proxy and updates routed clients.</small>
      </label>
      <label>
        <span>Codex port</span>
        <input type="number" min={1024} max={65535} value={form.codexPort} onChange={(e) => set('codexPort', Number(e.target.value))} />
        <small>A second listener that Codex uses as its OpenAI base URL, because Codex cannot use an HTTPS proxy.</small>
      </label>
      <label>
        <span>headroom URL</span>
        <input type="url" value={form.headroomUrl} onChange={(e) => set('headroomUrl', e.target.value)} />
        <small>Where the proxy sends API requests. A local URL can be run by this app.</small>
      </label>
      <label>
        <span>Check interval, seconds</span>
        <input type="number" min={10} max={3600} value={form.checkIntervalSec} onChange={(e) => set('checkIntervalSec', Number(e.target.value))} />
        <small>How often client configs are re-checked; file changes are noticed immediately anyway.</small>
      </label>
      <label className="check">
        <input type="checkbox" checked={form.autoRepair} onChange={(e) => set('autoRepair', e.target.checked)} />
        <span>Restore proxy settings when they disappear from a routed client's config</span>
      </label>
      {window.api.platform === 'desktop' && <label className="check">
        <input type="checkbox" checked={form.autostart} onChange={(e) => set('autostart', e.target.checked)} />
        <span>Start at login, hidden in the tray</span>
      </label>}
      <HeadroomSettings value={form.headroom} onChange={(v) => set('headroom', v)} external={headroomExternal} />
      <div className="actions">
        <button type="submit" className="primary" disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        {message && <span className={message.ok ? 'saved' : 'error-inline'}>{message.text}</span>}
      </div>
    </form>
  )
}

/** A log box that stays scrolled to the newest line. */
function LiveLog({ lines }: { lines: string[] }): React.JSX.Element {
  const ref = useRef<HTMLPreElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight
  }, [lines])
  return <pre ref={ref} className="log">{lines.join('\n')}</pre>
}

function Stats({ stats }: { stats: CompressorStats }): React.JSX.Element {
  const { lifetime, session } = stats
  const days = stats.daily.slice(-14)
  const max = Math.max(1, ...days.map((d) => d.tokensSaved))
  return (
    <section className="card stats">
      <header>
        <h2>headroom savings</h2>
      </header>
      <div className="tiles">
        <div>
          <span className="value">{compact.format(lifetime.tokensSaved)}</span>
          <span className="label">tokens saved</span>
        </div>
        <div>
          <span className="value">{usd.format(lifetime.compressionSavingsUsd)}</span>
          <span className="label">saved by compression</span>
        </div>
        <div>
          <span className="value">{usd.format(lifetime.cacheSavingsUsd)}</span>
          <span className="label">saved by cache</span>
        </div>
        <div>
          <span className="value">{int.format(lifetime.requests)}</span>
          <span className="label">requests</span>
        </div>
      </div>
      {session && (
        <p className="detail">
          Current session: {int.format(session.requests)} requests, {compact.format(session.tokensSaved)} tokens saved
        </p>
      )}
      {days.length > 0 && (
        <div className="bars" aria-label="Tokens saved per day">
          {days.map((d) => (
            <div key={d.day} className="bar" title={`${d.day}: ${int.format(d.tokensSaved)} tokens`}>
              <span style={{ height: `${(d.tokensSaved / max) * 100}%` }} />
              <small>{d.day.slice(8)}</small>
            </div>
          ))}
        </div>
      )}
      <RecentRequests recent={stats.recent} messagesLogged={stats.messagesLogged} />
    </section>
  )
}

type Tab = 'overview' | 'savings' | 'tools' | 'api' | 'requests' | 'settings'
const TABS: [Tab, string][] = ([['overview', 'Overview'], ['savings', 'Savings'], ['tools', 'Tools'], ['api', 'API'], ['requests', 'Requests'], ['settings', 'Settings']] as [Tab, string][])

const SUMMARY: Record<AppStatus['overall'], string> = {
  ok: 'Everything is running. Routed clients go through the local compressor.',
  degraded: 'Running, but something needs a look. See the cards below.',
  down: 'The proxy is not running, so no client is routed through it.',
  unknown: 'Checking…'
}

// Outline icons (24-unit grid, stroked with the text colour) so tabs need no icon dependency.
const ICONS: Record<Tab, string> = {
  overview: 'M3 12h4l3-8 4 16 3-8h4',
  savings: 'M3 3v18h18M8 17v-5M13 17V8M18 17v-9',
  tools: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z',
  api: 'M8 6l-6 6 6 6M16 6l6 6-6 6M14 4l-4 16',
  requests: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  settings: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6'
}
const TabIcon = ({ tab }: { tab: Tab }): React.JSX.Element => (
  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={ICONS[tab]} />
  </svg>
)

export function App(): React.JSX.Element {
  const appUpdate = useAppUpdates()
  const [status, setStatus] = useState<AppStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<{ target: 'proxy' | 'compressor'; action: Action } | null>(null)
  const [tab, setTab] = useState<Tab>('overview')
  const [installLog, setInstallLog] = useState<string[]>([])
  const [toolBusy, setToolBusy] = useState(false)
  const [tools, setTools] = useState<ToolInfo[]>([])

  useEffect(() => {
    void window.api.getStatus().then(setStatus)
    const offStatus = window.api.onStatus(setStatus)
    const offTools = window.api.onTools(setTools)
    void window.api.getTools().then(setTools).catch(() => {})
    const offLog = window.api.onInstallLog((line) => setInstallLog((l) => [...l.slice(-200), line]))
    return () => {
      offStatus()
      offTools()
      offLog()
    }
  }, [])

  async function toggle(id: string, enabled: boolean): Promise<void> {
    setBusy(true)
    setError(null)
    try {
      const result = await window.api.setClientEnabled(id, enabled)
      setStatus(result.status)
      if (!result.ok) setError(result.error ?? 'failed')
    } finally {
      setBusy(false)
    }
  }

  async function runAction(target: 'proxy' | 'compressor', action: Action): Promise<void> {
    setBusyAction({ target, action })
    setError(null)
    if (action === 'install') setInstallLog([])
    try {
      const result = target === 'proxy'
        ? await window.api.proxyAction(action as ProxyAction)
        : await window.api.compressorAction(action as CompressorAction)
      setStatus(result.status)
      if (result.error) setError(result.error)
    } finally {
      setBusyAction(null)
    }
  }

  if (!status) return <main className="loading">Loading…</main>
  const flow = flowState(status)

  return (
    <main>
      <header className="top">
        <div>
          <h1>
            <span className={`dot ${status.overall}`} /> AI Desktop Proxy
            {appUpdate && <span className="badge version" title="Installed version">v{appUpdate.currentVersion}</span>}
            {appUpdate?.version && appUpdate.version !== appUpdate.currentVersion && (
              <button className="badge version update-badge" onClick={() => setTab('settings')}
                title="Open Settings → App updates">
                {appUpdate.phase === 'ready' ? `v${appUpdate.version} ready to install` : `v${appUpdate.version} available`}
              </button>
            )}
          </h1>
          <p className="subtitle">{SUMMARY[status.overall]}</p>
        </div>
        <div className="top-actions">
          <CheckNow onStatus={setStatus} />
          {window.api.platform === 'server' && <form method="post" action="/logout"><button type="submit">Sign out</button></form>}
        </div>
      </header>
      <nav className="tabs" role="tablist">
        {TABS.map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>
            <TabIcon tab={id} />
            {label}
            {id === 'overview' && <span className={`dot ${status.overall}`} />}
          </button>
        ))}
      </nav>
      {error && (
        <div className="error" role="alert">
          <span className="error-text">{error}</span>
          <button onClick={() => setError(null)} aria-label="Dismiss">×</button>
        </div>
      )}
      {/* The server build is updated by replacing its image, so it has no in-app updates to show. */}
      {window.api.platform === 'desktop' && tab !== 'settings' && <AppUpdates state={appUpdate} />}
      {window.api.platform === 'desktop' && tab === 'settings' && <AppUpdates state={appUpdate} settings />}
      {tab === 'settings' && (
        <SettingsPanel onSaved={setStatus} headroomExternal={status.compressorInfo?.managed === 'external'} />
      )}
      {tab === 'overview' && <>
        <Flow flow={flow}
          clients={status.clientList.map((c) => (
            <Client key={c.id} client={c} tools={tools} busy={busy || toolBusy || busyAction !== null} onToggle={(on) => void toggle(c.id, on)} />
          ))}
          ports={status.clientList.map((c) => `:${c.id === 'codex' ? status.proxyInfo?.codexPort ?? '' : status.proxyInfo?.port ?? ''}`)}
          providers={flow.routes.map((r) => (
            <section key={r.id} className="card provider">
              <header><h2>{r.provider}</h2></header>
              {PROVIDER_HOSTS[r.provider]?.map((h) => <p key={h} className="path">{h}</p>)}
              <p className={`route ${r.route}`}><strong>{r.name}</strong>: {ROUTE_LABEL[r.route]}</p>
            </section>
          ))}>
          <Card title={`Proxy (${status.proxyInfo?.engine === 'builtin' ? 'built in' : 'mitmproxy'})`} status={status.proxy}>
            {status.proxyInfo && (
              <ServiceControls
                buttons={proxyButtons(status.proxyInfo)}
                showLogs={status.proxyInfo.unit !== 'missing'}
                loadLogs={() => window.api.proxyLogs()}
                busy={busyAction?.target === 'proxy' ? busyAction.action : busyAction || toolBusy ? 'start' : null}
                onAction={(a) => void runAction('proxy', a)}
                note={status.proxyInfo.listening && status.compressor.health === 'down'
                  ? 'headroom is down: API requests go straight to Anthropic and OpenAI, without compression.'
                  : null}
              />
            )}
          </Card>
          <Card title="Compressor (headroom)" status={status.compressor}>
            {status.compressorInfo && (
              <ServiceControls
                buttons={compressorButtons(status.compressorInfo)}
                showLogs={status.compressorInfo.unit !== 'missing'}
                loadLogs={() => window.api.compressorLogs()}
                busy={busyAction?.target === 'compressor' ? busyAction.action : busyAction || toolBusy ? 'start' : null}
                onAction={(a) => void runAction('compressor', a)}
              />
            )}
          </Card>
        </Flow>
      </>}
      {/* Kept mounted so a running tool action and its state survive switching tabs. */}
      <div hidden={tab !== 'tools'}>
        <Tools disabled={busy || toolBusy || busyAction !== null} onBusy={setToolBusy} onLogStart={() => { setInstallLog([]) }}
          headroom={{ status: status.compressor, stats: status.stats }} />
        <Rules />
      </div>
      <div hidden={tab !== 'api'}>
        <Api disabled={busy || toolBusy || busyAction !== null} onLogStart={() => { setInstallLog([]) }} />
      </div>
      {tab === 'requests' && <RequestLog disabled={busy || toolBusy || busyAction !== null} />}
      {installLog.length > 0 && (
        <section className="card install">
          <header>
            <h2>Install log</h2>
            {busyAction === null && !toolBusy && <button className="link" onClick={() => setInstallLog([])}>Close</button>}
          </header>
          <LiveLog lines={installLog} />
        </section>
      )}
      {tab === 'savings' && (status.stats
        ? <Stats stats={status.stats} />
        : <section className="card empty">
            <h2>No savings to show yet</h2>
            <p className="detail">headroom is not answering at the configured URL. Start it on the Overview tab, then send a few requests through the proxy.</p>
          </section>)}
      <ConfirmDialog />
      <footer>
        {appUpdate && <>AI Desktop Proxy v{appUpdate.currentVersion} · </>}Last check: {status.checkedAt ? new Date(status.checkedAt).toLocaleTimeString() : 'never'}
      </footer>
    </main>
  )
}
