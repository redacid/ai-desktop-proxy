import { useEffect, useState } from 'react'
import type { RulesSettings, RulesState } from '@shared/ipc'

/** Codex does not save notes on the server's own instructions alone. */
const MEMORY_RULE = '- When a decision, plan or lasting fact comes up, save it to Basic Memory (bm_write) without being asked, and say so in one line. Look there first (bm_search) when a question may concern earlier work.'

/** Rules for every project, kept in Claude Code's and Codex's global files. */
export function Rules(): React.JSX.Element | null {
  const [state, setState] = useState<RulesState | null>(null)
  const [draft, setDraft] = useState<RulesSettings | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const show = (s: RulesState): void => { setState(s); setDraft({ text: s.text, claude: s.claude, codex: s.codex, api: s.api }) }
  useEffect(() => { window.api.getRules().then(show, (e: unknown) => setError(e instanceof Error ? e.message : String(e))) }, [])

  async function save(): Promise<void> {
    if (!draft) return
    setBusy(true)
    setError(null)
    try {
      const result = await window.api.saveRules(draft)
      if (result.ok) show(result.state)
      else { setState(result.state); setError(result.error ?? 'Saving failed') }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  if (!state || !draft) return error ? <p className="error">{error}</p> : null
  const changed = (['text', 'claude', 'codex', 'api'] as const).some((k) => draft[k] !== state[k])
  const differs = [state.files.claude.note, state.files.codex.note].some((n) => n?.includes('Save writes'))
  const box = (key: 'claude' | 'codex' | 'api', label: React.ReactNode, note?: string | null): React.JSX.Element => (
    <label className="check">
      <input type="checkbox" checked={draft[key]} disabled={busy} onChange={(e) => setDraft({ ...draft, [key]: e.target.checked })} />
      <span> {label}</span>
      {note && <span className="detail small"> · {note}</span>}
    </label>
  )
  return (
    <section className="card rules">
      <header><h2>Shared rules</h2></header>
      <p className="detail">Rules agents follow in every project. Keep them short: every session carries them. Do not put passwords here.</p>
      <textarea aria-label="Shared rules" value={draft.text} disabled={busy} rows={8} spellCheck={false}
        placeholder={'- Answer in Ukrainian.\n- Commit, push and open pull requests only when I ask.'}
        onChange={(e) => setDraft({ ...draft, text: e.target.value })} />
      {box('claude', <>Claude Code (<code>{state.files.claude.file}</code>)</>, state.files.claude.note)}
      {box('codex', <>Codex (<code>{state.files.codex.file}</code>)</>, state.files.codex.note)}
      {box('api', 'Answers to API requests')}
      <p className="detail small">Codex follows its file in API requests too, when it uses that login. Restart agent sessions after saving.</p>
      {error && <p className="error-inline" role="alert">{error}</p>}
      <div className="actions">
        <button className="primary" disabled={busy || !(changed || differs)} onClick={() => void save()}>{busy ? 'Saving…' : 'Save'}</button>
        {!draft.text.includes('bm_write') && (
          <button disabled={busy} title="Tells agents to save and look up notes; Codex does not do it on its own"
            onClick={() => setDraft({ ...draft, text: [draft.text.trimEnd(), MEMORY_RULE].filter(Boolean).join('\n') })}>Add rule for Basic Memory</button>
        )}
      </div>
    </section>
  )
}
