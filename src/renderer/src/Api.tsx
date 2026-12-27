import { useEffect, useState } from 'react'
import { EFFORTS, VERBOSITY, type ApiAction, type ApiSettings, type ApiState, type LoginSource, type ModelTuning, type SubscriptionInfo, type AudioEngine, type VaultAgent, type VaultAgentState, type VaultState, type WhisperDevice, type WhisperModel } from '@shared/ipc'

const SOURCE_LABEL: Record<LoginSource, string> = {
  existing: 'Your own login',
  app: "The app's login"
}

/** Default model, reasoning level and (Codex) verbosity and Fast for requests to one subscription. */
function Tuning({ sub, tuning, locked, onChange }: {
  sub: SubscriptionInfo
  tuning: ModelTuning
  locked: boolean
  onChange: (t: ModelTuning) => void
}): React.JSX.Element {
  const name = (id: string): string => id.split('/').slice(1).join('/')
  // Codex models take different levels: offer those of the chosen default model, or all of them.
  const chosen = sub.models.find((m) => name(m.id) === tuning.model)
  const efforts = chosen?.efforts ?? EFFORTS[sub.id]
  const set = (patch: Partial<ModelTuning>): void => onChange({ ...tuning, ...patch })
  return (
    <fieldset className="tuning" disabled={locked}>
      <legend>Model settings</legend>
      <label>
        Default model
        <select value={tuning.model} onChange={(e) => set({ model: e.target.value })}>
          <option value="">Tool default</option>
          {tuning.model && !chosen && <option value={tuning.model}>{tuning.model}</option>}
          {sub.models.map((m) => <option key={m.id} value={name(m.id)}>{name(m.id)}</option>)}
        </select>
      </label>
      {efforts.length > 0 && (
        <label>
          Reasoning
          <select value={tuning.effort} onChange={(e) => set({ effort: e.target.value })}>
            <option value="">Tool default</option>
            {tuning.effort && !efforts.includes(tuning.effort) && <option value={tuning.effort}>{tuning.effort} (not for this model)</option>}
            {efforts.map((e) => <option key={e} value={e}>{e}</option>)}
          </select>
        </label>
      )}
      {sub.id === 'codex' && <>
        <label>
          Verbosity
          <select value={tuning.verbosity} onChange={(e) => set({ verbosity: e.target.value })}>
            <option value="">Tool default</option>
            {VERBOSITY.map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
        </label>
        <label className="check">
          <input type="checkbox" checked={tuning.fast} onChange={(e) => set({ fast: e.target.checked })} />
          Fast (quicker answers, uses more of the plan's limits)
        </label>
      </>}
      <p className="detail small">
        Applies to every API request to {sub.name}; options in a request (reasoning_effort, temperature…) are ignored.
        {' '}The default model is used for requests that name only <code>{sub.id}</code>.
      </p>
    </fieldset>
  )
}

function copy(text: string): void {
  // The web interface over plain HTTP (no TLS on the ingress) has no clipboard API; the text stays selectable there.
  void navigator.clipboard?.writeText(text)
}

/** One subscription: installed or not, which login it uses, logging in and out, its models. */
function Subscription({ sub, tuning, locked, onSource, onTuning, act }: {
  sub: SubscriptionInfo
  tuning: ModelTuning
  locked: boolean
  onSource: (source: LoginSource) => void
  onTuning: (tuning: ModelTuning) => void
  act: (action: ApiAction) => Promise<void>
}): React.JSX.Element {
  const [code, setCode] = useState('')
  const flow = sub.login?.state === 'running' ? sub.login : null
  const badge = !sub.program ? 'not installed' : sub.loggedIn === null ? 'login unknown' : sub.loggedIn ? 'logged in' : 'not logged in'
  const health = !sub.program || sub.loggedIn === false ? 'down' : sub.loggedIn ? 'ok' : 'unknown'
  return (
    <section className="card subscription">
      <header>
        <span className={`dot ${health}`} />
        <h2>{sub.name}</h2>
        <span className={`badge ${health === 'ok' ? '' : 'warn'}`}>{badge}</span>
      </header>
      <p className="detail">
        {sub.program ? <>{sub.version ?? 'installed'} · {sub.program}</> : 'The command-line tool is not installed.'}
        {sub.account && <> · {sub.account}</>}
      </p>
      {!sub.program && sub.install && <>
        <p className="path">{sub.install}</p>
        <div className="actions"><button className="primary" disabled={locked} onClick={() => void act({ action: 'install', provider: sub.id })}>Install</button></div>
      </>}
      {sub.program && <>
        <label className="source">
          Login
          <select value={sub.source} disabled={locked} onChange={(e) => onSource(e.target.value as LoginSource)}>
            {(Object.keys(SOURCE_LABEL) as LoginSource[]).map((s) => <option key={s} value={s}>{SOURCE_LABEL[s]}</option>)}
          </select>
        </label>
        <p className="detail small">
          {sub.source === 'existing'
            ? `Uses the account you logged in with in ${sub.name} yourself. To change it, log in with the tool in a terminal.`
            : `A separate login kept by the app, so the API can use another account than your own ${sub.name}.`}
        </p>
        {sub.source === 'app' && !flow && (
          <div className="actions">
            <button className={sub.loggedIn ? '' : 'primary'} disabled={locked} onClick={() => void act({ action: 'login', provider: sub.id })}>
              {sub.loggedIn ? 'Log in again' : 'Log in'}
            </button>
            {sub.loggedIn && <button disabled={locked} onClick={() => void act({ action: 'logout', provider: sub.id })}>Log out</button>}
          </div>
        )}
        {flow && (
          <div className="login-flow">
            {!flow.url && <p className="detail"><span className="spinner" /> Starting {sub.name}…</p>}
            {flow.url && <p className="detail">1. Open the login page{flow.userCode ? ' and enter this code' : ''}:</p>}
            {flow.url && <p><a href={flow.url} target="_blank" rel="noreferrer">Open login page ↗</a> <button className="link" onClick={() => copy(flow.url!)}>Copy link</button></p>}
            {flow.userCode && <p className="user-code">{flow.userCode}</p>}
            {flow.wantsCode && <>
              <p className="detail">2. Paste the code the page shows:</p>
              <form className="code-form" onSubmit={(e) => { e.preventDefault(); void act({ action: 'send-code', provider: sub.id, code }).then(() => setCode('')) }}>
                <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="Code" autoFocus />
                <button className="primary" disabled={!code.trim()}>Send</button>
              </form>
            </>}
            {flow.checkingCode && <p className="detail"><span className="spinner" /> Checking the code…</p>}
            {sub.id === 'codex' && flow.url && <p className="detail"><span className="spinner" /> Waiting for you to confirm on the page…</p>}
            <div className="actions"><button onClick={() => void act({ action: 'cancel-login', provider: sub.id })}>Cancel</button></div>
          </div>
        )}
        {sub.login && sub.login.state === 'failed' && <p className="error-inline">Login failed: {sub.login.error}</p>}
        {sub.models.length > 0 && (
          <ul className="tool-chips models" aria-label="Models">
            {sub.models.map((m) => <li key={m.id} className="model" title={m.name}>{m.id}</li>)}
          </ul>
        )}
        <Tuning sub={sub} tuning={tuning} locked={locked} onChange={onTuning} />
      </>}
    </section>
  )
}

/** VoiceStudioRed's address and key, saved when a field loses focus (not on every key). */
function VoiceStudioFields({ value, onSave }: { value: { url: string; key: string }; onSave: (v: { url: string; key: string }) => void }): React.JSX.Element {
  const [url, setUrl] = useState(value.url)
  const [key, setKey] = useState(value.key)
  useEffect(() => { setUrl(value.url); setKey(value.key) }, [value.url, value.key])
  const save = (): void => { if (url !== value.url || key !== value.key) onSave({ url, key }) }
  return <>
    <label>
      Address
      <input type="text" value={url} placeholder="http://127.0.0.1:3900" onChange={(e) => setUrl(e.target.value)} onBlur={save} />
    </label>
    <label>
      API key
      <input type="password" value={key} placeholder="only if VoiceStudioRed asks for one" autoComplete="off"
        onChange={(e) => setKey(e.target.value)} onBlur={save} />
    </label>
  </>
}

const AGENTS: [VaultAgent, string][] = [['claude', 'Claude Code'], ['codex', 'Codex']]
const AGENT_STATE: Record<VaultAgentState, string> = {
  missing: 'not installed', off: 'not added', on: 'added for all projects', stale: 'added with an old address or key',
  'by-hand': 'added by hand', foreign: 'has another MCP server named "vault"', unreadable: 'its config could not be read'
}

/** The agents' vault: its login (the secrets are sent once and never come back), and how agents connect to it. */
function VaultCard({ vault, apiOn, locked, act }: { vault: VaultState; apiOn: boolean; locked: boolean; act: (a: ApiAction) => Promise<void> }): React.JSX.Element {
  const [url, setUrl] = useState(vault.url)
  const [clientId, setClientId] = useState(vault.clientId)
  const [clientSecret, setClientSecret] = useState('')
  const [password, setPassword] = useState('')
  const [editing, setEditing] = useState(false)
  // Settings that worked: forget what was typed.
  useEffect(() => {
    setUrl(vault.url)
    setClientId(vault.clientId)
    setClientSecret('')
    setPassword('')
    if (vault.saved) setEditing(false)
  }, [vault.url, vault.clientId, vault.saved])
  const health = !vault.enabled || !apiOn ? 'unknown' : vault.error ? 'down' : vault.accounts === null ? 'unknown' : 'ok'
  // The server build has no keyring to keep the secrets with: there they come from a Kubernetes Secret.
  const editable = !vault.managed && window.api.platform === 'desktop'
  const claude = `claude mcp add --scope user --transport http vault ${vault.mcpUrl} --header "Authorization: Bearer ${vault.key}"`
  const codex = `[mcp_servers.vault]\nurl = "${vault.mcpUrl}"\nhttp_headers = { Authorization = "Bearer ${vault.key}" }\n`
  return (
    <section className="card vault">
      <header>
        <span className={`dot ${health}`} />
        <h2>Agents&apos; vault</h2>
        {!vault.managed && vault.saved && (
          <label className="switch" title={vault.enabled ? 'Close the vault to agents' : 'Open the vault to agents'}>
            <input type="checkbox" checked={vault.enabled} disabled={locked}
              onChange={(e) => void act({ action: e.target.checked ? 'vault-on' : 'vault-off' })} />
            <span />
          </label>
        )}
      </header>
      <p>
        Lets agents use accounts from a separate Bitwarden or Vaultwarden login over MCP. They see names, addresses and your
        notes; the app fills in the password and sends the request only to an address saved in the entry.
      </p>
      <p className="health">
        {!vault.saved ? 'not set up' : !vault.enabled ? 'off' : !apiOn ? 'waiting for the API to start'
          : vault.accounts === null ? (vault.error ? 'not open' : 'opening…') : <>
            {vault.accounts} account{vault.accounts === 1 ? '' : 's'} from <a href={vault.url} target="_blank" rel="noreferrer">{vault.url}</a>
          </>}
      </p>
      {vault.error && <p className="error-inline">{vault.error}</p>}
      {editable && (!vault.saved || editing) && (
        <fieldset className="tuning" disabled={locked}>
          <label>Server address
            <input type="text" value={url} placeholder="https://vault.example.com" onChange={(e) => setUrl(e.target.value)} />
          </label>
          <label>Client ID
            <input type="text" value={clientId} placeholder="user.xxxxxxxx-…" autoComplete="off" onChange={(e) => setClientId(e.target.value)} />
          </label>
          <label>Client secret
            <input type="password" value={clientSecret} autoComplete="off" onChange={(e) => setClientSecret(e.target.value)} />
          </label>
          <label>Master password
            <input type="password" value={password} autoComplete="new-password" onChange={(e) => setPassword(e.target.value)} />
          </label>
          <button disabled={!url || !clientId || !clientSecret || !password}
            onClick={() => void act({ action: 'vault-save', url, clientId, clientSecret, password }).then(() => { setClientSecret(''); setPassword('') })}>
            Check and save
          </button>
          {editing && <button onClick={() => setEditing(false)}>Cancel</button>}
        </fieldset>
      )}
      {vault.saved && (
        <label className="check">
          <input type="checkbox" checked={vault.write} disabled={locked || vault.managed} onChange={(e) => void act({ action: 'vault-write', on: e.target.checked })} />
          <span> Agents may add and change accounts and SSH keys</span>
        </label>
      )}
      {vault.saved && vault.write && (
        <label className="check">
          <input type="checkbox" checked={vault.autoApprove} disabled={locked || vault.managed} onChange={(e) => void act({ action: 'vault-write', on: true, autoApprove: e.target.checked })} />
          <span> …without asking for approval</span>
        </label>
      )}
      {vault.saved && vault.write && (
        <p className="detail small">
          They cannot delete entries. {vault.autoApprove
            ? 'Nothing waits for you: an agent can add any address to an account and send its secrets there.'
            : 'A new name or other addresses for an account that has a secret wait for your approval here.'}{' '}
          Restart agent sessions after changing this.
        </p>
      )}
      {vault.saved && (
        <label className="check">
          <input type="checkbox" checked={vault.apiRequests} disabled={locked || vault.managed} onChange={(e) => void act({ action: 'vault-api', on: e.target.checked })} />
          <span> Give the vault to API requests (Claude and Codex)</span>
        </label>
      )}
      {vault.saved && vault.apiRequests && (
        <p className="detail small">Whoever has the API key can now use every account in the vault. The program that sends the request does not see these calls.</p>
      )}
      {vault.enabled && vault.managed && vault.agents && (
        <p className="detail small">The agents in this container; for agents elsewhere copy the settings below.</p>
      )}
      {vault.enabled && vault.agents && AGENTS.map(([agent, name]) => {
        const state = vault.agents![agent]
        return (
          <p key={agent}>
            {name}: {AGENT_STATE[state]}{' '}
            {(state === 'off' || state === 'stale') && (
              <button disabled={locked} onClick={() => void act({ action: 'vault-connect', agent })}>{state === 'off' ? `Add to ${name}` : 'Update'}</button>
            )}{' '}
            {(state === 'on' || state === 'stale') && (
              <button className="link" disabled={locked} onClick={() => void act({ action: 'vault-disconnect', agent })}>Remove from {name}</button>
            )}
          </p>
        )
      })}
      {vault.saved && (
        <p>
          {vault.enabled && <>
            <button className="link" onClick={() => copy(claude)}>Copy command for Claude Code</button>{' '}
            <button className="link" onClick={() => copy(codex)}>Copy config for Codex</button>{' '}
            <button className="link" disabled={locked} onClick={() => void act({ action: 'vault-check' })}>Read again</button>{' '}
          </>}
          {!vault.managed && <>
            <button className="link" disabled={locked} onClick={() => setEditing(true)}>Change login</button>{' '}
            <button className="link" disabled={locked} onClick={() => void act({ action: 'vault-remove' })}>Remove</button>
          </>}
        </p>
      )}
      <p className="detail small">
        {!editable ? 'Set with the vault values of the Helm chart (or the ADP_VAULT_ variables). ' : 'Use an account made only for agents, never your own. The client ID and secret are in its web vault under Settings → Security → Keys; '
          + 'the secrets are kept encrypted with the system keyring. '}
        {vault.agents && 'Restart agent sessions after adding the vault. '}
        The copies are for agents on other computers and contain the vault&apos;s key; the Codex lines go at the end of <code>~/.codex/config.toml</code>.
      </p>
    </section>
  )
}

/** Piper voices offered on the card; others from huggingface.co/rhasspy/piper-voices are kept when already set. */
const PIPER_VOICES: [string, string][] = [
  ['uk_UA-lada-medium', 'Ukrainian: Lada (63 MB)'], ['uk_UA-tetiana-high', 'Ukrainian: Tetiana, high (114 MB)'],
  ['uk_UA-mykyta-high', 'Ukrainian: Mykyta, high (114 MB)'], ['uk_UA-oleksa-high', 'Ukrainian: Oleksa, high (114 MB)'],
  ['uk_UA-ukrainian_tts-medium', 'Ukrainian: three voices (77 MB)'], ['uk_UA-lada-x_low', 'Ukrainian: Lada, small (21 MB)'],
  ['en_US-lessac-medium', 'English (US): Lessac (63 MB)'], ['en_US-amy-medium', 'English (US): Amy (63 MB)'],
  ['de_DE-thorsten-medium', 'German: Thorsten (63 MB)'], ['pl_PL-gosia-medium', 'Polish: Gosia (63 MB)']
]

/** Common Whisper languages; the app accepts any ISO-639-1 code Whisper knows. */
const LANGUAGES: [string, string][] = [
  ['uk', 'Ukrainian'], ['en', 'English'], ['de', 'German'], ['pl', 'Polish'], ['fr', 'French'], ['es', 'Spanish'],
  ['it', 'Italian'], ['pt', 'Portuguese'], ['cs', 'Czech'], ['ru', 'Russian']
]

const WHISPER_CHOICES: [WhisperModel, string][] = [
  ['tiny', 'tiny (75 MB, fastest)'], ['base', 'base (145 MB)'], ['small', 'small (480 MB)'], ['medium', 'medium (1.5 GB)'],
  ['large-v3-turbo', 'large-v3-turbo (1.6 GB, accurate and fast)'], ['large-v3', 'large-v3 (3 GB, most accurate)']
]

export function Api({ disabled, onLogStart }: { disabled: boolean; onLogStart: () => void }): React.JSX.Element {
  const [state, setState] = useState<ApiState | null>(null)
  const [port, setPort] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showKey, setShowKey] = useState(false)

  useEffect(() => {
    const off = window.api.onApi(setState)
    void window.api.getApi().then((s) => { setState(s); setPort(String(s.port)) }).catch((e) => setError(String(e)))
    return off
  }, [])

  if (!state) return <section className="card">Loading…</section>
  const t = state.transcription

  async function save(patch: Partial<ApiSettings>): Promise<void> {
    if (!state) return
    setBusy(true)
    setError(null)
    try {
      const { enabled, sources, tuning, jetbrains, logRequests, mcpTools, memory, transcription } = state
      const result = await window.api.saveApi({ enabled, port: Number(port), sources, tuning, jetbrains, logRequests, mcpTools, memory, transcription, ...patch })
      setState(result.state)
      setPort(String(result.state.port))
      if (result.error) setError(result.error)
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  /** Turning Whisper on or picking a new model, device or engine downloads first; its output goes to the install log. */
  async function transcription(patch: Partial<ApiSettings['transcription']>): Promise<void> {
    if (!state) return
    const next = { ...state.transcription, ...patch }
    if (next.enabled && next.engine === 'whisper' && ('enabled' in patch || 'model' in patch || 'device' in patch || 'engine' in patch || ('voice' in patch && next.voice))) onLogStart()
    await save({ transcription: next })
  }

  async function act(action: ApiAction): Promise<void> {
    setBusy(true)
    setError(null)
    if (action.action === 'install' || action.action === 'vault-save') onLogStart()
    try {
      const result = await window.api.apiAction(action)
      setState(result.state)
      if (result.error) setError(result.error)
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const locked = disabled || busy
  const health = !state.enabled ? 'unknown' : state.listening ? 'ok' : 'down'
  const example = `curl ${state.baseUrl}/chat/completions \\
  -H "Authorization: Bearer ${showKey ? state.key : '<key>'}" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "claude/sonnet", "messages": [{"role": "user", "content": "Hello"}]}'`

  return <>
    <section className="card api">
      <header>
        <span className={`dot ${health}`} />
        <h2>Local API</h2>
        <label className="switch" title={state.enabled ? 'Stop the API' : 'Start the API'}>
          <input type="checkbox" checked={state.enabled} disabled={locked} onChange={(e) => void save({ enabled: e.target.checked })} />
          <span />
        </label>
      </header>
      <p className="detail">
        An OpenAI-compatible API on this computer that answers with your Claude, ChatGPT and Gemini subscriptions,
        through their own command-line tools. It runs while the app runs.
      </p>
      <p className="health">{!state.enabled ? 'off' : state.listening ? `listening · ${state.active} running · ${state.served} answered` : 'not running'}</p>
      {state.error && <p className="error-inline">{state.error}</p>}
      {state.lastError && <p className="note">Last error: {state.lastError}</p>}
      <dl className="api-facts">
        <dt>Base URL</dt>
        <dd><code>{state.baseUrl}</code> <button className="link" onClick={() => copy(state.baseUrl)}>Copy</button></dd>
        <dt>Docs</dt>
        <dd>
          {state.listening
            ? <><a href={state.docsUrl} target="_blank" rel="noreferrer">Swagger UI ↗</a>{' '}
              <a href={state.docsUrl.replace(/\/docs$/, '/openapi.json')} target="_blank" rel="noreferrer">openapi.json ↗</a></>
            : <span className="detail">available while the API runs</span>}
        </dd>
        <dt>API key</dt>
        <dd>
          <code>{showKey ? state.key : '•'.repeat(24)}</code>{' '}
          <button className="link" onClick={() => setShowKey(!showKey)}>{showKey ? 'Hide' : 'Show'}</button>{' '}
          <button className="link" onClick={() => copy(state.key)}>Copy</button>{' '}
          <button className="link" disabled={locked} onClick={() => void act({ action: 'regenerate-key' })}>New key</button>
        </dd>
        <dt>Port</dt>
        <dd>
          <form className="code-form" onSubmit={(e) => { e.preventDefault(); void save({ port: Number(port) }) }}>
            <input type="number" min={1024} max={65535} value={port} onChange={(e) => setPort(e.target.value)} />
            <button disabled={locked || Number(port) === state.port}>Save</button>
          </form>
        </dd>
      </dl>
      <pre className="example">{example}</pre>
      <p className="detail small">
        Models are <code>claude/…</code>, <code>codex/…</code> and <code>gemini/…</code> (see <code>GET /v1/models</code>),
        or just <code>claude</code>, <code>codex</code>, <code>gemini</code> for the default model set below. Claude and Codex also take
        function calling and images.
      </p>
    </section>
    {window.api.platform === 'desktop' && (
      <section className="card jetbrains">
        <header>
          <span className={`dot ${!state.jetbrains || !state.enabled ? 'unknown' : state.jetbrainsError ? 'down' : 'ok'}`} />
          <h2>JetBrains agents</h2>
          <label className="switch" title={state.jetbrains ? 'Remove the agents' : 'Add the agents'}>
            <input type="checkbox" checked={state.jetbrains} disabled={locked} onChange={(e) => void save({ jetbrains: e.target.checked })} />
            <span />
          </label>
        </header>
        <p className="detail">
          Adds <b>Codex (AI Desktop Proxy)</b> and <b>Claude Agent (AI Desktop Proxy)</b> to the agents of JetBrains AI Assistant
          (IntelliJ IDEA, GoLand, PyCharm…) and of JetBrains AIR, when it is installed. They answer through this API with your subscriptions; no JetBrains AI plan or
          API key sign-in in the IDE is needed.
        </p>
        <p className="health">{!state.jetbrains ? 'off' : !state.enabled ? 'waiting for the API to start' : state.jetbrainsError ? 'not written' : 'added'}</p>
        {state.jetbrainsError && <p className="error-inline">{state.jetbrainsError}</p>}
        <p className="detail small">
          The IDE downloads the agents with npx the first time you pick one. Installed AIR after turning this on? Turn it off and on again. Codex uses the default model set for Codex below.
        </p>
      </section>
    )}
    <section className="card transcription">
      <header>
        <span className={`dot ${!t.enabled || !state.enabled ? 'unknown' : 'ok'}`} />
        <h2>Audio</h2>
        <label className="switch" title={t.enabled ? 'Stop answering speech requests' : 'Answer speech requests'}>
          <input type="checkbox" checked={t.enabled} disabled={locked}
            onChange={(e) => void transcription({ enabled: e.target.checked })} />
          <span />
        </label>
      </header>
      <p className="detail">
        Answers OpenAI&apos;s speech-to-text (<code>POST /v1/audio/transcriptions</code>) and text-to-speech
        (<code>POST /v1/audio/speech</code>) on this computer: with a local Whisper model (speech-to-text only; run by uv with
        faster-whisper, downloaded once after you confirm) or by forwarding to VoiceStudioRed&apos;s own API.
      </p>
      <fieldset className="tuning" disabled={locked}>
        <legend>Engine</legend>
        <label>
          Answered by
          <select value={t.engine} onChange={(e) => void transcription({ engine: e.target.value as AudioEngine })}>
            <option value="whisper">Local: Whisper and Piper</option>
            <option value="voicestudio">VoiceStudioRed (speech-to-text and text-to-speech)</option>
          </select>
        </label>
        <label>
          Language
          <select value={t.language} onChange={(e) => void transcription({ language: e.target.value })}>
            <option value="">Auto (the request&apos;s, or detected)</option>
            {t.language && !LANGUAGES.some(([code]) => code === t.language) && <option value={t.language}>{t.language}</option>}
            {LANGUAGES.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
          </select>
        </label>
        {t.engine === 'whisper' ? <>
          <label>
            Model
            <select value={t.model} onChange={(e) => void transcription({ model: e.target.value as WhisperModel })}>
              {WHISPER_CHOICES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
          <label>
            Runs on
            <select value={t.device} onChange={(e) => void transcription({ device: e.target.value as WhisperDevice })}>
              <option value="cpu">CPU</option>
              <option value="cuda" disabled={!state.hardware.gpu && t.device !== 'cuda'}>
                {state.hardware.gpu ? `GPU: ${state.hardware.gpu}` : 'NVIDIA GPU (none found)'}
              </option>
            </select>
          </label>
          {t.device === 'cpu' && (
            <label>
              CPU threads
              <select value={t.threads} onChange={(e) => void transcription({ threads: Number(e.target.value) })}>
                <option value={0}>Default (4)</option>
                {Array.from({ length: state.hardware.cpus }, (_, i) => i + 1).map((n) =>
                  <option key={n} value={n}>{n}{n === state.hardware.cpus ? ' (all)' : ''}</option>)}
              </select>
            </label>
          )}
          <label>
            Voice (Piper)
            <select value={t.voice} onChange={(e) => void transcription({ voice: e.target.value })}>
              <option value="">Off (no text-to-speech)</option>
              {t.voice && !PIPER_VOICES.some(([id]) => id === t.voice) && <option value={t.voice}>{t.voice}</option>}
              {PIPER_VOICES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
        </> : <VoiceStudioFields value={t.voicestudio} onSave={(voicestudio) => void transcription({ voicestudio })} />}
      </fieldset>
      <p className="detail small">
        {t.engine === 'whisper' ? <>
          The model set here answers every request; the request&apos;s own <code>model</code> (e.g. <code>whisper-1</code>) is ignored.
          Bigger models are more accurate, slower and need more memory; one recording is transcribed at a time.
          More CPU threads finish sooner but slow the rest of the computer meanwhile. The GPU needs an NVIDIA card and its driver;
          choosing it downloads the CUDA libraries (about 1 GB) once. Text-to-speech uses Piper with the voice set here
          (the request&apos;s <code>voice</code> is ignored); each voice is downloaded once after you confirm, and formats other than
          WAV need ffmpeg.
        </> : <>
          Requests go to VoiceStudioRed with its API key; the request&apos;s <code>model</code> is replaced by the alias of the engine
          active in VoiceStudioRed (pick engines and voices there), and <code>voice</code> is passed on as sent. VoiceStudioRed
          must be running; its desktop app listens on <code>http://127.0.0.1:3900</code>, a RunPod pod on its HTTPS address.
        </>}
        {' '}Detection can mistake close languages (Ukrainian for Russian): set the language you speak.
      </p>
    </section>
    <section className="card mcp-tools">
      <header><h2>MCP servers for API requests</h2></header>
      <label className="check">
        <input type="checkbox" checked={state.mcpTools} disabled={busy} onChange={(e) => void save({ mcpTools: e.target.checked })} />
        <span> Give API requests the MCP servers connected on the Tools tab (Claude and Codex)</span>
      </label>
      {state.mcpTools && (
        <label className="check">Basic Memory{' '}
          <select value={state.memory} disabled={busy} onChange={(e) => void save({ memory: e.target.value as ApiSettings['memory'] })}>
            <option value="off">Off</option>
            <option value="read">Read the notes</option>
            <option value="write">Read and add notes</option>
          </select>
        </label>
      )}
      {state.mcpTools && state.memory !== 'off' && (
        <p className="detail small">Whoever has the API key can read every note, also those you save in your own sessions.{state.memory === 'write'
          && ' Text a request brings in, such as an e-mail, can end up in the notes and mislead later sessions.'}</p>
      )}
      <p className="detail small">MarkItDown, Context7 and Codebase Memory, each for the client it is connected to. Whoever has the API key can then open web
        addresses this machine reaches and read the code Codebase Memory has indexed. Answers start a little later.</p>
    </section>
    <VaultCard vault={state.vault} apiOn={state.listening} locked={locked} act={act} />
    {error && <p className="error">{error}</p>}
    {state.subscriptions.map((sub) => (
      <Subscription key={sub.id} sub={sub} locked={locked} tuning={state.tuning[sub.id]}
        onSource={(source) => void save({ sources: { ...state.sources, [sub.id]: source } })}
        onTuning={(t) => void save({ tuning: { ...state.tuning, [sub.id]: t } })}
        act={act} />
    ))}
  </>
}
