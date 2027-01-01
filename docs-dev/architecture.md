# Architecture

## Processes

```
┌────────────── Electron app ─────────────────────────────┐
│ Renderer (React, src/renderer)                          │
│   └─ window.api ── preload (contextBridge) ── IPC ──┐   │
│ Main process (src/main)                             ▼   │
│   ClientManager ── ClaudeCodeAdapter ── ~/.claude/settings.json
│                 └─ CodexAdapter ────── ~/.codex/config.toml
│   ProxyManager ─── systemctl --user ── ai-desktop-proxy.service ── mitmdump + cdp_addon.py
│   HeadroomService ─ systemctl --user ── ai-desktop-proxy-headroom.service ── headroom proxy
│   HeadroomBackend ─ HTTP /health, /stats-history, /transformations/feed
│   StatusMonitor, AppTray, AppStore, Autostart           │
└─────────────────────────────────────────────────────────┘
```

All file, process and network work happens in the main process. The renderer only shows state and sends
commands over typed IPC; it has no Node access (`contextIsolation`).

The proxy and headroom run as **systemd user services**, not as children of the app. Quitting or crashing the app
must never leave clients pointing at a dead proxy port, so the services outlive it.

## Server build (containers)

`headless.ts` runs the same `Core` without Electron, for the container image (`Dockerfile`) and the Helm chart
(`charts/ai-desktop-proxy`). The container has no systemd user manager, so `ProxyManager` and `HeadroomService` get
the `Supervisor`'s runner: they still write their unit files to `~/.config/systemd/user` and call `systemctl`, and
the supervisor parses `ExecStart`/`Environment`/`UnsetEnvironment` back out of those files (inverse of
`quoteArg`) and runs them as child processes. On start it starts every unit file it finds, as systemd does for
enabled units. `ss` (iproute2 in the image) sees the children, so `ownsPort` and the port checks work unchanged.
There are no client adapters (nothing in the container to route) and `ToolManager` offers only MarkItDown, Context7 and Basic Memory (`ids`).

The renderer is unchanged apart from `window.api.platform`: in the browser `web-api.ts` defines `window.api` over
`fetch` and `EventSource` (the preload is absent there), and the Tools tab, start at login and app updates are hidden
or disabled. Confirmations become `confirm:request` events answered with `confirm:answer`; with no interface open, or
no answer in ten minutes, the answer is no, so nothing that needs a confirmation runs unconfirmed.

The web interface signs users in with a password (`ADP_WEB_PASSWORD`, from a Secret in the chart), compared in
constant time on SHA-256 digests; sessions are random 32-byte ids in memory (a restart signs everyone out), cookie
`HttpOnly; SameSite=Strict` (and `Secure` behind HTTPS). A `POST` whose `Origin` is not the request's host is refused,
RPC needs `application/json`, and only channels in `handlers()` (own properties) are callable. Like the API, the
interface answers only Host names that are local or listed (`ADP_WEB_ALLOWED_HOSTS`: the chart's web ingress hosts and
web Service names), with 421 otherwise, so DNS rebinding cannot reach it even with sign-in turned off; `/healthz`
is exempt because kubelet probes by the pod's IP.

The API's protection against DNS rebinding stays: `ApiExposure.allowedHosts` (`ADP_API_ALLOWED_HOSTS`) adds exact host
names, with any port, to 127.0.0.1/localhost/[::1] on our port. The chart fills it with the API ingress hosts and the
API Service's cluster names. The desktop passes no exposure, so it listens on 127.0.0.1 and accepts only local
names, as before. `/openapi.json` reached through an allowed name describes that address (with
`X-Forwarded-Proto`), so Swagger UI's "Try it out" goes back through the ingress.

## Request path

This describes mitmdump. The [built-in proxy](own-proxy.md) uses the same ports and routes, runs in the app's process
and is chosen in Settings.

1. A client started with `HTTPS_PROXY=http://127.0.0.1:<port>` opens a `CONNECT` to mitmdump.
2. mitmdump decrypts only `api.anthropic.com:443` and `api.openai.com:443` (`--allow-hosts`); everything else is
   tunnelled untouched.
   The client trusts mitmproxy's CA through `NODE_EXTRA_CA_CERTS`; the system trust store is never changed.
3. The addon (`resources/mitmproxy/cdp_addon.py`) rewrites the request target to headroom while headroom's
   `/health` answers (checked every 5 s in a background thread, ignoring proxy variables). Otherwise the request
   goes to the API directly. The `Host` header stays `api.anthropic.com`.
4. Routing happens in the `requestheaders` hook: with `stream_large_bodies=1` the body is streamed to whatever
   server is chosen there. `connection_strategy=lazy` avoids opening an API connection a routed request never
   uses.
5. headroom runs with proxy variables unset (`UnsetEnvironment=` in its unit), so it reaches the API directly and
   cannot loop back through mitmdump.

### Codex

Codex (CLI and desktop app) sends requests from Rust and cannot be made to trust our CA through an environment in
its config, but its built-in `openai` provider takes `openai_base_url` from `config.toml` for both API-key and
ChatGPT logins. The same mitmdump therefore runs a second listener, `--mode reverse:https://api.openai.com@<codex
port>` (default 8878), next to `--mode regular@<proxy port>`, and Codex's base URL is `http://127.0.0.1:<codex
port>/v1`. Codex talks plain HTTP and WebSocket to it, so no certificate is involved.

1. While headroom is healthy, the addon sends every request from the reverse listener to headroom with the path
   unchanged (`/v1/responses`, `/v1/models`, WebSocket upgrades). headroom picks the upstream itself: chatgpt.com
   for a ChatGPT login (a `ChatGPT-Account-Id` header), api.openai.com for an API key.
2. While headroom is down, a request with `ChatGPT-Account-Id` goes to `https://chatgpt.com/backend-api/codex`
   with `/v1` replaced by that prefix, which is where Codex would send it without a base URL; anything else goes
   to the reverse mode's upstream, api.openai.com.
3. `api.openai.com:443` is in `--allow-hosts` so the reverse listener's TLS to it is handled by mitmproxy. On the
   regular listener a `CONNECT` to api.openai.com is therefore decrypted too, but the addon leaves those requests
   alone: only the reverse listener's OpenAI traffic is routed.
4. Codex sends its API key or ChatGPT token to the reverse listener in plain HTTP. Any local user could bind that
   port while our service is not on it, so the adapter declares it as `plaintextPort()`, and `ClientManager` lets
   Codex point there only while `ProxyManager.ownsPort` sees our service's main PID listening on it. `ss` cannot
   see other users' processes, so an unidentified owner counts as not ours. The port checked is the one the config
   points at (the last `AppliedRecord`), not only the one in settings. When it is not ours, the base URL is
   removed in that check, without the failsafe's 5 s wait and whether or not auto-restore is on. The status
   monitor re-checks clients whenever the listeners or their owner change, so this follows within one poll
   (5 s with the window open, 30 s in the tray). Changing a port in Settings suspends all clients before the
   proxy moves and resumes them after.

## Main-process modules

| Module | Responsibility |
|---|---|
| `core.ts` | `Core`: everything but the window, shared by both builds. Wiring of the managers below, user actions (`runProxyAction`, `runCompressorAction`, `saveSettings`, API actions), one service action at a time (`exclusive`), and `handlers()`: the request channels of `ipc.ts`. Asks through `CoreUi.confirm` |
| `index.ts` | Desktop build: Electron, native dialogs, tray, window, app updates; registers `Core.handlers()` with `ipcMain` |
| `headless.ts` | Server build (plain Node, `out/main/headless.js`): `Core` with no client adapters and no tool integrations (`apiClients`: the Overview's clients are the API's Claude Code and Codex, from `status.ts` `apiClients`, routed while `Core.routed` says the API uses our proxy), `Supervisor` instead of systemd, `WebServer` instead of the window; configured from `ADP_*` variables |
| `web.ts` | `WebServer`: the built renderer over HTTP, `POST /rpc/<channel>`, one server-sent event stream for push channels and confirmations, password sign-in |
| `proxy/supervisor.ts` | `Supervisor`: a `Runner` that answers `systemctl --user`/`journalctl --user` by running the unit files' `ExecStart` as children (`Restart=always`, logs kept in memory and printed) |
| `clients/types.ts` | `ClientAdapter` interface, `AppliedRecord` (what we wrote into a config) |
| `clients/claude-code.ts` | Claude Code adapter: `env` block of `~/.claude/settings.json` |
| `clients/codex.ts` | Codex adapter: top-level `openai_base_url` in `$CODEX_HOME/config.toml` (default `~/.codex`), edited as text and checked with `smol-toml` |
| `clients/manager.ts` | `ClientManager`: watches config dirs, periodic checks, auto-restore, failsafe, enable/disable, suspend/resume |
| `proxy/manager.ts` | `ProxyManager`: find/install mitmdump, render the unit, set up/start/stop/remove, wait until serving |
| `proxy/builtin.ts` | `BuiltinProxy`: runs the built-in proxy instead of mitmdump (`proxyEngine: 'builtin'`), checks headroom's `/health` every 5 s, keeps its log in memory |
| `proxy/server.ts` | `ProxyServer`: the two listeners, TLS for `api.anthropic.com`, blind tunnels, streaming, WebSocket. A refused connection to headroom sends the request to the provider at once |
| `proxy/tap.ts` | `AgentLog`: entries of the agents' model requests, read from copies of bodies (gzip, br, zstd undone), events and WebSocket frames. `FrameReader` follows every Codex socket even while the log is off, so it can be turned on later. Errors here never reach the request |
| `proxy/route.ts` | Where a request goes; the same rules as `cdp_addon.py`, change both |
| `proxy/ca.ts` | The built-in proxy's authority in `<userData>/proxy-ca/` (limited by a name constraint) and server certificate, written as DER |
| `proxy/systemd.ts` | Unit rendering with systemd-safe quoting; `systemctl --user` / `journalctl --user` wrapper |
| `proxy/tools.ts` | Finding `uv` and uv-installed tools, port owner via `ss`, `PortTakenError` |
| `proxy/exec.ts` | Shell-free command runner; streaming runner for installs (whole lines) |
| `compressors/headroom.ts` | `HeadroomBackend`: `/health`, `/stats-history` and `/transformations/feed` parsing (recent requests and their bodies) |
| `compressors/headroom-service.ts` | `HeadroomService`: install/run headroom as a user service, external detection |
| `compressors/headroom-options.ts` | headroom options: defaults, validation, mapping to `headroom proxy` flags and service environment, argument splitting |
| `integrations/rules.ts` | Shared rules: one text kept as a marked block in Claude Code's `CLAUDE.md` and Codex's `AGENTS.md`; both edits are worked out before either is written, and a damaged block is refused. `forApi()` sends them with API runs: Claude Code's skip `CLAUDE.md` (`--setting-sources project`), while Codex reads `AGENTS.md` even with `--ignore-user-config`, so it is left out then |
| `integrations/tools.ts` | `apiServers()`: the connected MCP servers for API runs (`mcpTools`, off by default), rebuilt from our pins, never copied from the config; MarkItDown runs without `file:` addresses (they reach `/proc/1/environ`), Codebase Memory with its read-only tool profile, Basic Memory only when `memory` is `read` or `write`, through a wrapper that refuses replacing and erasing. Independent tool detection, durable update-check cadence, reviewable action plans, native plugin/RTK setup and verified RTK downloads; tool stats (`rtk gain` JSON; Ponytail's band ledger, or its `ponytail-gain` benchmark; Chisle's compress stats); client plugins (`PLUGINS`) uvx-run MCP servers (`MCP_SERVERS`) and npx-run ones (`NPX_SERVERS`: Context7, Codebase Memory) as tables; ccusage runs in the background with the pin from `ccusage.json` and its report is cached for 10 minutes |
| `subscriptions/cli.ts` | Headless runs of Claude Code (`-p`, stream-json), Codex CLI (`exec --json`) and Gemini CLI (`--output-format json`): argument building, transcript of a chat, output parsing, error kinds (login, limit, missing, timeout), API keys stripped from the environment |
| `subscriptions/logins.ts` | `Subscriptions`: per tool installed/version/login state and models (`codex debug models`), and the app's own logins in `<userData>/subscriptions/<id>` (link + pasted code; Gemini in a pseudo-terminal through Python's `pty`) |
| `subscriptions/server.ts` | `ApiServer`: OpenAI-compatible `/v1/models` and `/v1/chat/completions` (JSON and SSE) on 127.0.0.1 with a bearer key, at most four tool processes at once; `/docs` and `/openapi.json` without the key (live models in the spec only with it); every request must carry a `Host` of 127.0.0.1, localhost or [::1] on our port, against DNS rebinding |
| `subscriptions/anthropic.ts` | Anthropic Messages format (`/v1/messages`, `count_tokens`): request to `ChatTurn`s and tools (`tool_result` blocks last, so a waiting bridge session finds them), answer as a message or its event stream |
| `subscriptions/responses.ts` | OpenAI Responses format (`/v1/responses`): input items to `ChatTurn`s; function, free-form (`custom`, as a one-argument `input` function) and namespaced tools (`additional_tools` items; non-default namespaces offered as `<ns>__<name>`, called back with `namespace`); answer as a response or its event stream |
| `subscriptions/wire.ts` | `Writer` (how a format writes text, the end and errors), JSON and SSE helpers, shared image and name checks |
| `subscriptions/bridge.ts` | `ToolBridge`: function calling (`tools`) through an MCP server per tool process at `/mcp/<token>`; holds the model's calls until the caller sends their results, stops idle sessions; moves paths in the tool's own temporary folder to the caller's working folder (`callerFolder`) |
| `subscriptions/requestlog.ts` | `RequestLog`: the request log on the Requests tab (`RequestLog.tsx`), in memory only (last 10 minutes, at most 100, bodies cut at 256 KiB), off by default (`api.logRequests`); `noteRoute` records the model a request ran with and proxy or direct, through an `AsyncLocalStorage` that `ApiServer.handle` sets per request. The built-in proxy has a second one for the agents (`logAgents`) |
| `subscriptions/whisper.ts` | `POST /v1/audio/transcriptions`: faster-whisper (`WHISPER_PACKAGE`, pinned, with PyAV pinned below 19 in `WHISPER_AV`, which dropped an argument faster-whisper 1.2.1 passes) run by `uv run --with` with an inline script, one process per request and one request at a time, on a temporary copy of the upload (multipart parsed with `Request.formData()`); model, device (`cpu` int8 with `cpu_threads`, or `cuda` float16 with pip's cuBLAS/cuDNN, which the script puts on `LD_LIBRARY_PATH` and re-execs itself for), threads and a language that overrides the request's come from `api.transcription` on the API tab; `Core.prepareWhisper` fetches the packages and model after a confirmation when transcription is turned on or the model or device changes, and refuses CUDA when `nvidia-smi` names no GPU (`Core.hardware`, also shown on the card); `formatTranscript` gives OpenAI's json/text/srt/vtt/verbose_json |
| `subscriptions/piper.ts` | `POST /v1/audio/speech` with the local engine: Piper (`PIPER_PACKAGE`, pinned) run by `uv run --with` with an inline script on a temporary text file, one text at a time, with the voice from `api.transcription.voice` loaded from `<userData>/piper` (downloaded by `Core.preparePiper` with `piper_tts.download_voices` after a confirmation); WAV is converted with ffmpeg for the other OpenAI formats |
| `server.ts` `voiceStudio()` | With `api.transcription.engine = 'voicestudio'`, `/v1/audio/transcriptions` (multipart rebuilt with `model=whisper-1` and the card's language) and `/v1/audio/speech` (JSON with `model=tts-1`) are forwarded to VoiceStudioRed's OpenAI-compatible API (`voiceStudioUrl` normalises the address) with its optional bearer key, and the answer is streamed back; the request log keeps audio answers as type and size |
| `subscriptions/rpc.ts` | `serveMcp`: one JSON-RPC request to an MCP server over streamable HTTP; shared by the bridge and the vault |
| `subscriptions/vault.ts` | `Vault`: the agents' vault, an MCP server at `/mcp/vault` with its own bearer key. Reads one account with `bw` (logs in anew at start, keeps the entries in memory for a minute; secrets go to `bw` only through its environment). `buildRequest` allows only the entry's own origins and no header that names another host; redirects are not followed; `hideSecrets` cleans answers and errors |
| `subscriptions/vault-edit.ts` | The tools for changes (`Vault.write`, off by default): new and changed `bw` items, templates without secrets for the user to fill in (`newTemplate`), and SSH keys through `ssh-keygen` in a private temporary folder. `needsApproval` names what `Vault.update` asks the user about in an entry with a secret: other origins, as otherwise an agent could have the secret sent to itself, and a new name, as the question names the entry by it |
| `subscriptions/vault-manager.ts` | `VaultManager`: the vault's settings, from the container's environment (`takeVaultConfig`, which deletes them from `process.env` so child processes do not inherit them; `/proc/<pid>/environ` of the app and tini still shows them to the pod's uid, as mounted files would be, so the CLIs the API runs must keep their shell and file tools off) or from `api.vault` in `state.json`, where the client secret and master password are one string encrypted by Electron's `safeStorage`. Stores settings only after they opened the vault; installs `BW_PACKAGE` into `<userData>/bitwarden-cli` (keep the version in step with the Dockerfile) |
| `subscriptions/vault-agents.ts` | `VaultAgents`: adds the vault, at its loopback address, to Claude Code (`claude mcp add-json`, with a `headersHelper` that reads `<userData>/vault-mcp-headers.json`, so the key is on no command line) and to Codex (a marked block at the end of `config.toml`; an edit that would change anything else is refused). In the container these are the CLIs of the image; `CLAUDE_CONFIG_DIR` and `CODEX_HOME` point them at the API's login folders, whose configs the API's own runs ignore (`--strict-mcp-config`, `--ignore-user-config`). With `apiRequests` (off by default) `cli.ts` adds the vault to those runs itself: Claude Code reads it from a private file in the run's folder, Codex takes the key from an environment variable |
| `subscriptions/jetbrains.ts` | `JetbrainsAgents`: the two ACP agents (Codex, Claude Agent) in `~/.jetbrains/acp.json` (and AIR's `acp.json` when AIR is installed) that answer through the API, and Codex's `config.toml` in `<userData>/jetbrains/codex` |
| `subscriptions/openapi.ts` | OpenAPI 3.1 description (current models as `model` examples) and the Swagger UI page, which loads swagger-ui-dist from jsDelivr pinned with SRI hashes |
| `subscriptions/api.ts` | `SubscriptionApi`: settings (`api` in `state.json`), start/stop, key, cached subscription checks for the API tab |
| `status.ts` | `StatusMonitor` (polling, combined health; `refresh(onStep)` reports each component for a manual check) and the status-line functions for each card |
| `store.ts` | `AppStore`: `state.json` with settings and per-client `{ enabled, applied }` |
| `settings.ts` | Validation of user settings |
| `autostart.ts` | XDG autostart entry |
| `fsutil.ts` | Atomic JSON and text writes that keep symlinks, permissions and Unicode; one-time backups |
| `proxy-env.ts` | The proxy environment for clients (proxy URL, CA, `NO_PROXY` hosts, Codex base URL); TCP port probe |
| `tray.ts`, `window.ts`, `paths.ts` | Tray menu and icon (health colour; busy animation while a service action runs), window (close hides), resource paths in dev and packaged builds |

`src/shared/ipc.ts` is the single contract between main and renderer: every channel and every type that crosses
it is defined there.

## IPC

| Channel | Direction | Payload |
|---|---|---|
| `status:get`, `status:refresh` | invoke | → `AppStatus` |
| `status:changed` | main → renderer | `AppStatus` after every check |
| `status:check-progress` | main → renderer | `CheckProgress` for each step of a `status:refresh` (clients, proxy, compressor, stats), sent only to the window that asked |
| `client:set-enabled` | invoke | `(id, enabled)` → `ActionResult` |
| `proxy:action`, `compressor:action` | invoke | `install \| setup \| start \| stop \| restart \| remove` → `ActionResult` |
| `proxy:logs`, `compressor:logs` | invoke | → last 80 journal lines |
| `proxy:install-log` | main → renderer | one line of install output (both services) |
| `settings:get`, `settings:save` | invoke | `UserSettings` → `ActionResult` |
| `compressor:request-detail` | invoke | request id → `RequestDetail` (messages from the client, sent to the provider, response) |
| `tools:get`, `tools:check` | invoke | → `ToolInfo[]` (cached state / forced registry and installation check) |
| `tools:action` | invoke | `(ToolId, ToolAction)` → `ToolActionResult`, after a native confirmation |
| `tools:changed` | main → renderer | `ToolInfo[]` after a check or action |
| `api:get`, `api:save`, `api:action` | invoke | → `ApiState`; `ApiSettings`; `ApiAction` (login, send-code, cancel-login, logout, install, regenerate-key) |
| `api:changed` | main → renderer | `ApiState` when the server, a request or a login moves on (at most every 200 ms) |

The Overview's request-path diagram is renderer-only: `renderer/src/routes.ts` derives each client's route
(compressed, uncompressed through the proxy, direct) from `AppStatus` and, with `clientTools`, which tools are active
in each client from `ToolInfo`; and `Flow.tsx` draws one lane per client (client → its
listener → headroom → its provider, with both fallbacks around the shared cards) over the cards from their measured
positions and animates one request at a time along each client's route (a `requestAnimationFrame`
loop that moves an SVG dot and toggles a `visiting` class on the cards; it stops while the window is hidden and with
`prefers-reduced-motion`).

Recent requests travel with `AppStatus.stats.recent` as metrics only; bodies are fetched on demand through
`compressor:request-detail`, because they can be large and are only kept when headroom runs with `--log-messages`.
The renderer turns messages into readable text in `src/renderer/src/messages.ts` (pure, unit tested).

## Local API

The API is the one network listener that runs inside the app, not as a systemd unit: it only serves while the app
runs, and nothing points at it automatically, so quitting cannot strand a client. It binds `127.0.0.1` and checks a
bearer key with a constant-time compare, because any local user can connect to the port.

Each request spawns the subscription's CLI in a fresh temporary directory with the API keys of all three providers
removed from its environment, so it answers from the subscription it is logged in with. Claude Code also gets
`--setting-sources project`: the user's settings would otherwise add their hooks, plugins, proxy environment and
`apiKeyHelper` (which turns a subscription request into an API-key one). Codex gets `--ignore-user-config`, a
read-only sandbox and `--disable` for every tool feature (`shell_tool`, `unified_exec`, `view_image`, apps, plugins,
browsers); Gemini gets `--extensions none` and a temporary `GEMINI_CLI_SYSTEM_SETTINGS_PATH` file that excludes all
its built-in tools and MCP servers. Without that, a prompt sent to the API could make the tool read local files and
return them. Model names must match `MODEL_NAME` and go as one `--model=<name>` argument, so a caller cannot slip an
option in. Codex and Gemini keep their own system prompt, so ours is prepended to the request. A closed HTTP connection aborts the request and kills the tool.
Since the user's settings (and with them the client routes the app wrote) are skipped, the route to our proxy is
passed per request instead (`route` in `index.ts`, `proxyEnvironment` and `command` in `cli.ts`): Claude Code and
Gemini CLI get `HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS` and `NO_PROXY` in their environment, Codex gets
`-c openai_base_url=<Codex listener>`. Only while our service holds that port (the same check that keeps clients from
sending credentials to a foreign listener) and, for the HTTPS proxy, the CA file exists; otherwise the request goes
direct. The API never starts or waits for the proxy.

All three formats (chat completions, Anthropic Messages, OpenAI Responses) parse into the same `ChatTurn[]` and
`ClientTool[]` and run through `ApiServer.serve`; only the `Writer` differs. Provider model names (`claude-…`,
`gpt-…`) map to a subscription in `parseModel`. An Anthropic `GET /v1/models` (with `anthropic-version`) gets the same
models in the Anthropic Models API shape (`type`, `id`, `display_name`, `created_at`, `has_more`, `first_id`,
`last_id`): JetBrains AIR's Anthropic account fills its model list from it (a 404 failed its Test Connection), and an
id like `claude/sonnet` or `codex/gpt-6-luna` routes through `parseModel` when a client sends it back.
The request log (`api.logRequests`) starts an entry in `ApiServer.handle` for every `/v1/` path except
`/v1/openapi.json`, keyed by the response in a `WeakMap`: `read` keeps the body, `body` the model and stream flag,
`target` the subscription, `serve` the functions, answer and tokens, and `res.write`/`res.end` are wrapped to keep
what goes back and the status when the response closes. No header but User-Agent is kept, so never the key. The
bridge's `/mcp/` calls are not logged. The renderer polls `api:requests` every 2 s while the switch is on. The list comes without bodies; an opened row asks for its own
(`requests:bodies`). `jsonview.ts` turns a body into
pretty-printed tokens (key, string, number, literal, punctuation) for colouring, per `data:` line for server-sent
events. It reads the text token by token instead of with `JSON.parse`, so a body cut at the limit is formatted up to
the cut; text that is not JSON (or events) gets null and is shown as it came; the two
view checkboxes live in the renderer's `localStorage` (`requestLog.view`), not in the app's settings.
For logged native Anthropic requests, an observer reads JSON responses (up to 32 Mi characters) or individual SSE events (up to 256 Ki characters) independently of the clipped preview. The latest cumulative usage replaces earlier counts.

With functions, the tool also gets `bridgeNote` in its system prompt: it runs read-only in an empty folder, and
without the note it took its own sandbox for the agent's and refused to write. The note names the tool's own folder, because Claude Code
puts it into its instructions even with `--system-prompt`, and the model then wrote the agent's files there. A system prompt over 64 KiB goes to
Claude Code with `--system-prompt-file` (Linux limits one argument to 128 KiB; an agent's prompt with its tool
descriptions can pass it).

Function calling goes through the tools' MCP support (`bridge.ts`). A request with `tools` starts the CLI with one MCP
server, `client`, served by the API itself at `/mcp/<token>` (streamable HTTP, JSON responses; the random token in
the path is the only credential, as the CLI cannot send the API key). Claude Code gets it through `--mcp-config` with
`--allowedTools mcp__client` (its built-in tools stay off with `--tools ""`); Codex through
`-c mcp_servers={client={url=…,default_tools_approval_mode="approve"}}`, since `codex exec` never asks. A `tools/call`
is held open (server-sent event response, headers sent at once) and returned to the HTTP caller as `tool_calls`, after
150 ms for more calls of the same step. The caller's next request with `role: "tool"` results whose ids belong to a
waiting session answers those MCP calls, and the same process continues; any other request starts a new session from
the written-out conversation. A session idle for 10 minutes, a cancelled request or API shutdown kills the process;
at most 8 sessions wait at once (the oldest idle one goes). The process may run for up to 2 hours. Gemini CLI is not
wired up yet: requests with `tools` for it get 400.

A Codex model that the login does not list (`codex debug models`) is replaced with the default model
(`chooseModel`): agents in IDEs offer their own model list, and a ChatGPT login rejects the others with 400.

Model settings (`api.tuning` in `state.json`, set on the API tab) apply to every request; request options such as
`reasoning_effort` are ignored, so a caller cannot raise how much of the plan a request uses. `validateApiSettings`
accepts only known values (`EFFORTS`, `VERBOSITY` in `ipc.ts`, `MODEL_NAME` for the default model) and `command()`
checks the level again, since they go on the command line: Claude Code `--effort=<level>`; Codex
`-c model_reasoning_effort=…`, `-c model_verbosity=…` and `-c service_tier="priority"` (its Fast mode). The Codex
levels each model takes come from `supported_reasoning_levels` in `codex debug models`. Gemini CLI takes only the
default model.

Images (`image_url` parts) are accepted only as base64 `data:` URLs of PNG, JPEG, GIF or WebP: the API never fetches a
URL, so a request cannot make it reach other hosts. `readMessages` replaces each with `[image N]` in the text and keeps
the data on the turn. Claude Code then gets `--input-format stream-json` and one user message whose content blocks are
the transcript text followed by the images; Codex gets the images written into the request's temporary folder and
attached with `--image` (its `view_image` tool, which could read any file, stays off). Gemini CLI could only read them
through its file tools, which stay off, so images for it get 400. The body limit is 32 MB.

"Your own login" leaves `CLAUDE_CONFIG_DIR`/`CODEX_HOME`/`GEMINI_CLI_HOME` alone; "the app's login" points them at
`<userData>/subscriptions/<id>`. The app never logs the user's own tool login in or out, and writes Gemini's
`security.auth.selectedType` only in its own folder. Installing a missing CLI runs `npm install --global --prefix
~/.local <package>` after a confirmation naming the command, inside `exclusive`.

JetBrains agents (`api.jetbrains`, desktop only). The IDE's own agents with "API Key" sign-in never finish preparing
with a local provider, so `JetbrainsAgents` adds two custom agents to `~/.jetbrains/acp.json` (`agent_servers`,
launched by the IDE with `npx --yes <ACP_PACKAGES>`). JetBrains AIR (Fleet-based) reads the same format from
`~/.config/JetBrains/Air/acp.json` (its `configsPath`), so the entries go there too, but only while that folder
exists: the app never creates AIR's config folder. Each file is applied on its own and the errors are joined, so a
broken file does not keep the agents out of the other. Codex gets `CODEX_HOME=<userData>/jetbrains/codex`, whose
`config.toml` makes the API its only provider (`wire_api = "responses"`, key in `experimental_bearer_token`) with a
real model name (`codex` alone gives Codex fallback model metadata, and it then believes it is read-only). Claude
Agent checks for a key before it starts, so its entry carries `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`, with
Claude Agent uses the selected Claude login profile. The ACP entry sets the local base URL and carries
the gateway key in `ANTHROPIC_CUSTOM_HEADERS` so the SDK can send and refresh its own OAuth credential.
The app does not copy the subscription token into either IDE configuration.

Claude Code puts its working folder in its instructions even with `--system-prompt`, and with the caller's tools the
model wrote the agent's files there; `bridgeNote` names that folder, and `callerFolder` reads the agent's working
folder (Claude Code's `Primary working directory:`, Codex's `<cwd>`) so `ToolBridge` replaces the tool's folder in
call arguments with it (or `.`). Newer Claude Code also sends `system` messages between the turns.

### Native Anthropic Messages

With `ADP_ANTHROPIC_API_KEY` configured, ordinary local authentication selects native forwarding for bare Claude model IDs and Anthropic-version model discovery. Explicit per-client upstream credentials take precedence.

On the Messages and token-count routes, the local key in `x-adp-api-key` selects native forwarding for a
`claude-…` model ID. After local Host and key checks, `anthropic-upstream.ts` opens a TLS connection to the
fixed Anthropic API host. It sends the original body bytes, query string and `anthropic-*` headers along
with the client's Claude login bearer token or Anthropic API key. The local key stays at the gateway.
Credential headers are excluded from the request log. The request and response bodies follow the usual
in-memory logging setting.

The native route skips the subscription CLI, MCP bridge and compressor. It pipes the upstream body and
preserves HTTP errors, SSE events and tool-use IDs so Claude Code can match each `safeguard_results` verdict
to its action. A caller disconnect aborts the upstream request. A transport failure before response headers
returns an Anthropic-formatted 502. Requests authenticated with the usual local bearer or `x-api-key`
header use the existing subscription route.

## Client state machine

### Independent tool lifecycle

`ToolManager` is separate from `ClientManager` and `StatusMonitor`. Optional RTK/Ponytail availability does
not change proxy health and their hooks survive proxy stop/remove. Main-process `exclusive` serializes
approved tool actions with service/settings actions. The renderer cannot supply commands or download URLs;
it supplies only validated tool/action identifiers. A plan is prepared read-only, including RTK's dry-run,
and approved before any mutation. Checks share in-flight work; background checks do not mutate tools.

The manager polls installations once per minute and stable release sources at most once per six hours,
unless explicitly forced. `tool-updates.json` persists release values and attempt timestamps across restarts,
including backoff after failed checks. Registry failure preserves the previous release value; malformed
native CLI output produces an unknown installation state and disables mutations. Native client lists may
also consult the client's configured plugin catalogs. No updater approval is inferred from elapsed time.

RTK release archives are downloaded from a version-specific official URL, bounded in size, SHA-256 checked,
and decompressed with a size limit. Only the regular root `rtk` entry is read; archive paths are never
extracted to the filesystem. A staged binary must report the expected version before atomic replacement.
The user-bin symlink is created exclusively and must remain ours; foreign binaries are never overwritten.
Native `rtk init` owns hook setup; native client plugin commands own Ponytail setup. There is no generic
rewrite of client configs and no automatic hook-trust approval. Headroom ownership is rechecked before
package mutation and before restarting an active service. Stopped services remain stopped after updates.

### Routing state machine

`ClaudeCodeAdapter.inspect` (and `CodexAdapter.inspect` likewise) classifies the config as `applied`, `absent`, `partial`, `conflict`, `missing` or
`error`. Values equal to the last `AppliedRecord` (for example the previous port) count as ours, so a port change
reads as `partial` and is repaired, not reported as a conflict.

`ClientManager.check` runs at start, 500 ms after any change in a watched config directory, on the check interval,
and when the proxy's listening state flips:

1. **Failsafe.** Enabled + `applied`, but the proxy has been down for 5 s → remove our settings, keep the client
   enabled.
2. **Auto-restore.** Enabled + `absent`/`partial`, auto-restore on, proxy serving, not held → apply again.
3. **Hold.** `suspendAll()` (before Stop/Remove) removes settings and holds restores until `resume()`, which runs
   after Start/Setup or when the proxy starts listening again.

## Invariants

These protect the user's configs and running sessions; keep them when changing code.

- Never overwrite a value we did not write. A foreign `HTTPS_PROXY` or `NODE_EXTRA_CA_CERTS` is a conflict, and so
  is a foreign `openai_base_url` or a `model_provider` other than `openai` in Codex's config.
- Codex's config is edited as text so comments survive: our key goes on the first line under a marker comment,
  removal deletes exactly that line, and every result is parsed before it is written. A line of ours edited by
  hand is reported, not guessed at.
- Remove only what the `AppliedRecord` says we wrote; `NO_PROXY` is merged and un-merged host by host.
- Never write a config we could not parse; never create a config on remove; never rewrite an unchanged file.
- Writes are atomic, keep symlinks (dotfiles), file mode and Unicode, and leave no temp files.
- Clients first on the way down (remove settings, then stop the proxy); proxy first on the way up.
- Never enable a client while nothing listens on the proxy port or the Codex port (one proxy serves both).
- The built-in proxy stops with the app, so quitting waits for `Core.stop()`, which takes the clients off it first. They
  stay enabled with no `AppliedRecord`, and the next start puts the settings back even with `autoRepair` off.
- Either proxy gives up its ports only after every client is off it, a restart from the app included: Codex sends its login in
  plain text to whoever holds the port. If a config cannot be changed, the action is refused, and quitting asks.
  A crash is not covered: nothing outside the app removes the settings then.
- Never point a client at a plain-HTTP port (Codex) unless our service's main process is seen holding it.
- Never start a service on a port another process holds; name the process and ask before stopping it.
- Never touch a headroom the app did not start.
- The agents' vault: a secret never goes into an MCP answer, an error, a log, a command line or (unencrypted) the
  settings file, and never to an origin its entry does not name. An agent cannot change the origins or the name of an entry with a
  secret without the user's approval, unless the user turned approval off (`autoApprove`, off by default; such changes are
  logged). Never use the user's own `bw` data folder.
- Install anything only after the user confirms a dialog that names the command. In the server build the dialog is
  in the browser, and no open interface means no.
- `~/.jetbrains/acp.json` and AIR's `~/.config/JetBrains/Air/acp.json`: change only the agent entries marked `AI_DESKTOP_PROXY=1`; refuse a file that does not
  parse and an agent of the same name without the mark. With the entries in it (and the API key) the file loses
  group and other access, the one mode change the app makes to a file it does not own.
- The local API accepts only local Host names on the desktop; extra names come only from the server build's
  environment, never from the UI.

## Rename from claude-desktop-proxy

The app was called Claude Desktop Proxy (`claude-desktop-proxy`) until it routed more than Claude. Old names are
only read, in `rename.ts`, to carry an installation over:

- On the first start without `~/.config/ai-desktop-proxy/state.json`, `state.json` and `tool-updates.json` are
  copied from `~/.config/claude-desktop-proxy` (dev builds) or `~/.config/Claude Desktop Proxy` (packaged), the
  app-managed RTK moves along, and `~/.local/bin/rtk` is re-pointed if it was our symlink. The old directory stays,
  because an old proxy unit still loads its addon from there until it is replaced.
- `claude-desktop-proxy.service` and `claude-desktop-proxy-headroom.service` count as ours (their main PIDs own
  the ports); the proxy card shows **Apply** (`unit: legacy`), and setup or remove disables and deletes them.
- A backup with the old `.bak-claude-desktop-proxy` suffix counts as the pre-app copy, so no post-app backup is made
  under the new name; the Codex marker line written under the old name is still recognised and removed.
- An old autostart entry is rewritten as `ai-desktop-proxy.desktop` and deleted.

## State

`~/.config/ai-desktop-proxy/state.json` (Electron `userData`):

```json
{
  "proxyEngine": "mitmproxy",
  "builtinOn": false,
  "logAgents": false,
  "proxyPort": 8877,
  "codexPort": 8878,
  "caFile": "/home/me/.mitmproxy/mitmproxy-ca-cert.pem",
  "headroomUrl": "http://127.0.0.1:6767",
  "headroom": { "mode": "cache", "rpm": null, "logMessages": false, "extraArgs": "", "…": "see HeadroomOptions" },
  "autoRepair": true,
  "checkIntervalSec": 60,
  "api": { "enabled": true, "port": 8879, "key": "adp-…", "sources": { "claude": "existing", "codex": "app", "gemini": "existing" },
    "tuning": { "claude": { "model": "sonnet", "effort": "high", "verbosity": "", "fast": false }, "codex": { "model": "", "effort": "medium", "verbosity": "low", "fast": true }, "gemini": { … } }, "jetbrains": false, "logRequests": false },
  "clients": {
    "claude-code": {
      "enabled": true,
      "applied": { "proxyUrl": "http://127.0.0.1:8877", "caFile": "…", "noProxyAdded": ["127.0.0.1", "localhost"] }
    },
    "codex": {
      "enabled": true,
      "applied": { "proxyUrl": "http://127.0.0.1:8878/v1", "caFile": "", "noProxyAdded": [] }
    }
  }
}
```

Missing headroom options are filled from defaults on load; a top-level `headroomLogMessages` from older
versions moves into `headroom.logMessages`.

The services' unit files are regenerated from these settings; the app compares them with what it would write and
shows **Apply** when they differ (`unit: outdated`), or when the unit came from `legacy/cdp.sh` (`legacy`).

## App updater

`updates.ts` owns app-update state independently from ToolManager (whose tool checks keep their existing cadence).
It checks stable releases every two hours, persists preferences and last check in `updates.json`, handles download
errors/progress, and permits explicit installation only when no service/tool action is running. Installation also
blocks new service/tool actions. electron-updater verifies downloaded checksums and invokes the native installer;
normal app quit never installs an update. Existing systemd services outlive the app. `AppUpdates.tsx` renders the
Settings controls and the dismissible global notice, connected through the typed preload IPC.

For deb and rpm the app starts itself again after the install (`relaunch.ts`) instead of electron-updater's
`app.relaunch()`: Chromium launches that process with `no_new_privs`, which every child inherits and which makes
setuid `pkexec` fail at once, so the next update could not be installed until the app was started by hand. A
detached waiter (the app binary with `ELECTRON_RUN_AS_NODE`, no shell) waits for the old process to exit, since the
single-instance lock is held until then, and starts the app with the same arguments. A process that already has
`no_new_privs` (`/proc/self/status`) does not try `pkexec`; it says to quit and start the app again. AppImage keeps
electron-updater's own start, which already spawns the new file directly.
