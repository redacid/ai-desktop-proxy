import { useEffect, useState } from 'react'
import type { ApiRequestEntry } from '@shared/ipc'

const int = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 })
const REFRESH_MS = 2000

/** JSON pretty-printed when it parses (a cut body does not), else as it came. */
function pretty(text: string): string {
  try { return JSON.stringify(JSON.parse(text), null, 2) } catch { return text }
}

function Body({ title, text, chars }: { title: string; text: string; chars: number }): React.JSX.Element {
  return (
    <div className="msgs">
      <h3>{title} <small>{int.format(chars)} chars{chars > text.length ? `, first ${int.format(text.length)} shown` : ''}</small></h3>
      <pre className="msg-body">{text ? pretty(text) : '—'}</pre>
    </div>
  )
}

function where(e: ApiRequestEntry): string {
  if (!e.subscription) return '—'
  const model = e.ranModel ?? (e.model?.includes('/') ? e.model.split('/').slice(1).join('/') : '')
  return `${e.subscription}${model ? ` / ${model}` : ''}${e.via ? ` (${e.via})` : ''}`
}

function Row({ e }: { e: ApiRequestEntry }): React.JSX.Element {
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
        <td className="num">{e.inputTokens === null ? '—' : `${int.format(e.inputTokens)} / ${int.format(e.outputTokens ?? 0)}`}</td>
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
              <Body title="Request" text={e.request} chars={e.requestChars} />
              <Body title="Response" text={e.response} chars={e.responseChars} />
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

/** The API's request log (requestlog.ts): a switch, and the latest requests while it is on. */
export function RequestLog({ on, locked, onToggle }: { on: boolean; locked: boolean; onToggle: (on: boolean) => void }): React.JSX.Element {
  const [entries, setEntries] = useState<ApiRequestEntry[]>([])
  const [error, setError] = useState<string | null>(null)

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
          <input type="checkbox" checked={on} disabled={locked} onChange={(e) => onToggle(e.target.checked)} />
          <span />
        </label>
      </header>
      <p className="detail">
        Shows the latest requests to this API: what came in, which subscription and model answered it (through the proxy or
        direct), and what went back. Kept in memory only, for the last 10 minutes and at most 100 requests; turning it off
        forgets them. Bodies hold your prompts and code.
      </p>
      {error && <p className="error-inline">{error}</p>}
      {on && (
        <div className="recent">
          {entries.length === 0 ? <p className="detail">No requests in the last 10 minutes.</p> : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>Time</th><th>Client</th><th>Endpoint</th><th>Model asked</th><th>Answered by</th><th className="num">Status</th><th className="num">Time</th><th className="num">Tokens in / out</th></tr>
                </thead>
                <tbody>{entries.map((e) => <Row key={e.id} e={e} />)}</tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
