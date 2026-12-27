import { useEffect, useMemo, useState } from 'react'
import type { ApiRequestEntry, ApiState } from '@shared/ipc'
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

function where(e: ApiRequestEntry): string {
  if (!e.subscription) return '—'
  const model = e.ranModel ?? (e.model?.includes('/') ? e.model.split('/').slice(1).join('/') : '')
  return `${e.subscription}${model ? ` / ${model}` : ''}${e.via ? ` (${e.via})` : ''}`
}

function Row({ e, view }: { e: ApiRequestEntry; view: View }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const failed = e.status !== null && e.status >= 400
  return (
    <>
      <tr className={open ? 'req open' : 'req'} onClick={() => setOpen(!open)}>
        <td><span className="caret">{open ? '▾' : '▸'}</span> {new Date(e.at).toLocaleTimeString()}</td>
        <td title={e.client ?? undefined}>{e.client?.split(/[ /]/)[0] || '—'}</td>
        <td>{e.method} {e.path.replace(/^\/v1/, '')}{e.stream ? ' (stream)' : ''}</td>
        <td>{e.model ?? '—'}</td>
        <td>{where(e)}{e.resumed ? ', function results' : ''}</td>
        <td className={failed ? 'num status-bad' : 'num'}>{e.status ?? '…'}</td>
        <td className="num">{e.ms === null ? '…' : `${(e.ms / 1000).toFixed(1)} s`}</td>
        <td className="num">{e.inputTokens === null && e.outputTokens === null ? '—' :
          `${e.inputTokens === null ? '—' : int.format(e.inputTokens)} / ${e.outputTokens === null ? '—' : int.format(e.outputTokens)}`}</td>
      </tr>
      {open && (
        <tr className="req-expanded">
          <td colSpan={8}>
            <div className="req-detail">
              <p className="detail small">
                {e.client ?? 'No User-Agent'}
                {e.tools ? ` · ${e.tools} functions offered` : ''}
                {e.toolCalls.length ? ` · called ${e.toolCalls.join(', ')}` : ''}
                {e.finish ? ` · finish: ${e.finish}` : ''}
              </p>
              <Body title="Request" text={e.request} chars={e.requestChars} view={view} />
              <Body title="Response" text={e.response} chars={e.responseChars} view={view} />
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

/** The Requests tab: the API's request log (requestlog.ts), its switch, and the latest requests while it is on. */
export function RequestLog({ disabled }: { disabled: boolean }): React.JSX.Element {
  const [api, setApi] = useState<ApiState | null>(null)
  const [saving, setSaving] = useState(false)
  const [entries, setEntries] = useState<ApiRequestEntry[]>([])
  const [error, setError] = useState<string | null>(null)
  const on = api?.logRequests ?? false

  useEffect(() => {
    const off = window.api.onApi(setApi)
    void window.api.getApi().then(setApi).catch((e) => setError(String(e)))
    return off
  }, [])

  async function toggle(next: boolean): Promise<void> {
    if (!api) return
    setSaving(true)
    setError(null)
    try {
      const { enabled, port, sources, tuning, jetbrains, mcpTools, memoryWrite, transcription } = api
      const result = await window.api.saveApi({ enabled, port, sources, tuning, jetbrains, logRequests: next, mcpTools, memoryWrite, transcription })
      setApi(result.state)
      if (result.error) setError(result.error)
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setSaving(false) }
  }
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
        <label className="switch" title={on ? 'Stop logging and forget the requests' : 'Log requests'}>
          <input type="checkbox" checked={on} disabled={!api || disabled || saving} onChange={(e) => void toggle(e.target.checked)} />
          <span />
        </label>
      </header>
      <p className="detail">
        Shows the latest requests to this API: what came in, which subscription and model answered it (through the proxy or
        direct), and what went back. Kept in memory only, for the last 10 minutes and at most 100 requests; turning it off
        forgets them. Bodies hold your prompts and code.
      </p>
      {api && !api.enabled && <p className="detail">The local API is off (API tab), so there are no requests to show.</p>}
      {error && <p className="error-inline">{error}</p>}
      {on && (
        <div className="log-view">
          <label><input type="checkbox" checked={view.pretty} onChange={(e) => changeView({ pretty: e.target.checked })} /> Format and colour JSON</label>
          <label title="Show the text inside JSON strings with real line breaks instead of \n escapes">
            <input type="checkbox" checked={view.readable} disabled={!view.pretty} onChange={(e) => changeView({ readable: e.target.checked })} /> Text with line breaks
          </label>
        </div>
      )}
      {on && (
        <div className="recent">
          {entries.length === 0 ? <p className="detail">No requests in the last 10 minutes.</p> : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>Time</th><th>Client</th><th>Endpoint</th><th>Model asked</th><th>Answered by</th><th className="num">Status</th><th className="num">Time</th><th className="num">Tokens in / out</th></tr>
                </thead>
                <tbody>{entries.map((e) => <Row key={e.id} e={e} view={view} />)}</tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
