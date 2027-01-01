import { useEffect, useMemo, useState } from 'react'
import type { AgentLogState, ApiState, RequestBodies, RequestSummary } from '@shared/ipc'
import { bodyTokens } from './jsonview'

const int = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 })
const REFRESH_MS = 2000

/** How bodies are shown; kept in this browser's storage, as it changes only the view. */
interface View { pretty: boolean; readable: boolean }
const VIEW_KEY = 'requestLog.view'
const DEFAULT_VIEW: View = { pretty: true, readable: true }

function loadView(): View {
  try { return { ...DEFAULT_VIEW, ...(JSON.parse(localStorage.getItem(VIEW_KEY) ?? '{}') as Partial<View>) } } catch { return DEFAULT_VIEW }
}

function Body({ title, text, chars, view }: { title: string; text: string; chars: number; view: View }): React.JSX.Element {
  // JSON (or events carrying JSON) formatted and coloured; anything else, such as a body cut at the limit, as it came.
  const tokens = useMemo(() => (view.pretty ? bodyTokens(text, { readable: view.readable }) : null), [text, view.pretty, view.readable])
  return (
    <div className="msgs">
      <h3>{title} <small>{int.format(chars)} chars{chars > text.length ? `, first ${int.format(text.length)} shown` : ''}</small></h3>
      <pre className="msg-body json">
        {!text ? '—' : tokens ? tokens.map(([kind, t], i) => <span key={i} className={`j-${kind}`}>{t}</span>) : text}
      </pre>
    </div>
  )
}

const SOURCES = { api: 'Local API', claude: 'Claude Code', codex: 'Codex' }
type Source = RequestSummary['source']

function where(e: RequestSummary): string {
  const via = e.via ? ` (${e.via})` : ''
  if (e.source !== 'api') return `${e.ranModel ?? '—'}${via}`
  if (!e.subscription) return '—'
  const model = e.ranModel ?? (e.model?.includes('/') ? e.model.split('/').slice(1).join('/') : '')
  return `${e.subscription}${model ? ` / ${model}` : ''}${via}`
}

function Detail({ e, view, earlier, onShow }: { e: RequestSummary; view: View; earlier: string | null; onShow: (id: string) => void }): React.JSX.Element {
  const [bodies, setBodies] = useState<RequestBodies | null>(null)
  useEffect(() => {
    let live = true
    void window.api.requestBodies(e.id).then((b) => { if (live && b) setBodies(b) }).catch(() => {})
    return () => { live = false }
  }, [e.id, e.requestChars, e.responseChars])
  return (
    <div className="req-detail">
      <p className="detail small">
        {e.client ?? 'No User-Agent'}
        {e.tools ? ` · ${e.tools} functions offered` : ''}
        {e.toolCalls.length ? ` · called ${e.toolCalls.join(', ')}` : ''}
        {e.finish ? ` · finish: ${e.finish}` : ''}
      </p>
      {e.continues && (
        <p className="detail small">
          Goes on from an earlier request, so only what is new was sent.{' '}
          {earlier ? <button className="link" onClick={() => onShow(earlier)}>Show that request</button> : 'That request is no longer in the log.'}
        </p>
      )}
      {bodies ? (
        <>
          <Body title="Request" text={bodies.request} chars={e.requestChars} view={view} />
          <Body title="Response" text={bodies.response} chars={e.responseChars} view={view} />
        </>
      ) : <p className="detail small">Loading…</p>}
    </div>
  )
}

function Row({ e, view, open, earlier, onToggle, onShow }: {
  e: RequestSummary; view: View; open: boolean; earlier: string | null; onToggle: () => void; onShow: (id: string) => void
}): React.JSX.Element {
  const failed = (e.status !== null && e.status >= 400) || e.finish === 'failed'
  return (
    <>
      <tr id={`req-${e.id}`} className={open ? 'req open' : 'req'} onClick={onToggle}>
        <td><span className="caret">{open ? '▾' : '▸'}</span> {new Date(e.at).toLocaleTimeString()}</td>
        <td title={e.client ?? undefined}>{e.source === 'api' ? e.client?.split(/[ /]/)[0] || '—' : SOURCES[e.source]}</td>
        <td>{e.method} {e.path.replace(/^\/v1/, '')}{e.stream && e.method !== 'WS' ? ' (stream)' : ''}</td>
        <td>{e.model ?? '—'}</td>
        <td>{where(e)}{e.resumed ? ', function results' : ''}{e.continues ? ', continued' : ''}</td>
        <td className={failed ? 'num status-bad' : 'num'}>{e.status ?? (e.ms === null ? '…' : e.finish === 'failed' ? 'failed' : '—')}</td>
        <td className="num">{e.ms === null ? '…' : `${(e.ms / 1000).toFixed(1)} s`}</td>
        <td className="num">{e.inputTokens === null && e.outputTokens === null ? '—' :
          `${e.inputTokens === null ? '—' : int.format(e.inputTokens)} / ${e.outputTokens === null ? '—' : int.format(e.outputTokens)}`}</td>
      </tr>
      {open && <tr className="req-expanded"><td colSpan={8}><Detail e={e} view={view} earlier={earlier} onShow={onShow} /></td></tr>}
    </>
  )
}

/** The Requests tab: the logs of the API and of the agents' own requests, their switches, and the latest requests. */
export function RequestLog({ disabled }: { disabled: boolean }): React.JSX.Element {
  const [api, setApi] = useState<ApiState | null>(null)
  const [saving, setSaving] = useState(false)
  const [entries, setEntries] = useState<RequestSummary[]>([])
  const [agents, setAgents] = useState<AgentLogState | null>(null)
  const [source, setSource] = useState<Source | 'all'>('all')
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set())
  const [error, setError] = useState<string | null>(null)
  const apiOn = api?.logRequests ?? false
  const on = apiOn || (agents?.on ?? false)

  useEffect(() => {
    const off = window.api.onApi(setApi)
    void window.api.getApi().then(setApi).catch((e) => setError(String(e)))
    void window.api.agentLog().then(setAgents).catch((e) => setError(String(e)))
    return off
  }, [])

  async function toggle(next: boolean): Promise<void> {
    if (!api) return
    setSaving(true)
    setError(null)
    try {
      const { enabled, port, sources, tuning, jetbrains, mcpTools, memory, transcription } = api
      const result = await window.api.saveApi({ enabled, port, sources, tuning, jetbrains, logRequests: next, mcpTools, memory, transcription })
      setApi(result.state)
      if (result.error) setError(result.error)
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setSaving(false) }
  }
  async function toggleAgents(next: boolean): Promise<void> {
    setSaving(true)
    setError(null)
    try { setAgents(await window.api.agentLog(next)) }
    catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setSaving(false) }
  }
  const setOpen = (id: string, open: boolean): void => setOpened((was) => {
    const next = new Set(was)
    if (open) next.add(id)
    else next.delete(id)
    return next
  })
  const show = (id: string): void => {
    setOpen(id, true)
    // After the row is there: the filter may have hidden it.
    setTimeout(() => document.getElementById(`req-${id}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }))
  }
  /** Entries by the provider's id of their answer, to find the one another goes on from. */
  const answers = useMemo(() => new Map(entries.filter((e) => e.answerId).map((e) => [e.answerId!, e.id])), [entries])
  const shown = source === 'all' ? entries : entries.filter((e) => e.source === source)
  const [view, setView] = useState<View>(loadView)
  const changeView = (patch: Partial<View>): void => {
    const next = { ...view, ...patch }
    setView(next)
    localStorage.setItem(VIEW_KEY, JSON.stringify(next))
  }

  useEffect(() => {
    if (!on) { setEntries([]); return }
    let live = true
    const load = (): void => {
      window.api.apiRequests().then((list) => { if (live) { setEntries(list); setError(null) } })
        .catch((e) => { if (live) setError(e instanceof Error ? e.message : String(e)) })
    }
    load()
    const timer = setInterval(load, REFRESH_MS)
    return () => { live = false; clearInterval(timer) }
  }, [on])

  return (
    <section className="card request-log">
      <header>
        <span className={`dot ${on ? 'ok' : 'unknown'}`} />
        <h2>Request log</h2>
      </header>
      <p className="detail">
        Shows the latest requests: what was asked, which model answered and by which way, and what went back. Kept in memory
        only, for the last 10 minutes and at most 100 requests of each kind; turning a log off forgets its requests. Bodies
        hold your prompts, your code and whatever secrets an agent read.
      </p>
      <div className="log-view">
        <label title={apiOn ? 'Stop logging and forget these requests' : 'Log requests to the local API'}>
          <input type="checkbox" checked={apiOn} disabled={!api || disabled || saving} onChange={(e) => void toggle(e.target.checked)} /> Requests to the local API
        </label>
        <label title={agents?.on ? 'Stop logging and forget these requests' : 'Log what Claude Code and Codex send through the proxy'}>
          <input type="checkbox" checked={agents?.on ?? false} disabled={!agents || disabled || saving || (!agents.available && !agents.on)}
            onChange={(e) => void toggleAgents(e.target.checked)} /> Claude Code and Codex
        </label>
      </div>
      {agents && !agents.available && <p className="detail">Requests of Claude Code and Codex can be shown only with the built-in proxy (Settings → Proxy).</p>}
      {apiOn && api && !api.enabled && <p className="detail">The local API is off (API tab), so it has no requests to show.</p>}
      {error && <p className="error-inline">{error}</p>}
      {on && (
        <div className="log-view">
          <label><input type="checkbox" checked={view.pretty} onChange={(e) => changeView({ pretty: e.target.checked })} /> Format and colour JSON</label>
          <label title="Show the text inside JSON strings with real line breaks instead of \n escapes">
            <input type="checkbox" checked={view.readable} disabled={!view.pretty} onChange={(e) => changeView({ readable: e.target.checked })} /> Text with line breaks
          </label>
          <label>Show <select value={source} onChange={(e) => setSource(e.target.value as Source | 'all')}>
            <option value="all">all requests</option>
            {Object.entries(SOURCES).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select></label>
        </div>
      )}
      {on && (
        <div className="recent">
          {shown.length === 0 ? <p className="detail">No requests in the last 10 minutes.</p> : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>Time</th><th>Client</th><th>Endpoint</th><th>Model asked</th><th>Answered by</th><th className="num">Status</th><th className="num">Time</th><th className="num">Tokens in / out</th></tr>
                </thead>
                <tbody>{shown.map((e) => (
                  <Row key={e.id} e={e} view={view} open={opened.has(e.id)} earlier={(e.continues && answers.get(e.continues)) || null}
                    onToggle={() => setOpen(e.id, !opened.has(e.id))} onShow={(id) => { setSource('all'); show(id) }} />
                ))}</tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
