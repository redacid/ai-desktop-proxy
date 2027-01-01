# Interface tour

The six tabs separate daily monitoring from configuration. The dot next to the application title and on
**Overview** reports overall health: green is healthy, amber needs attention, red means a component is down,
and grey means it has not been checked. **Check now** checks everything immediately, shows each step while it runs
and what it found when it finishes.

These screenshots show the real application UI with fixed demonstration data. The `/home/demo` paths, savings
and tool versions are examples, not measurements from your computer. Screenshots were captured in the light theme;
the app also follows your system's dark theme. Select a screenshot to open it at full size.

## Overview: keep the request path healthy

[![Overview tab: clients, proxy, headroom and the AI provider in request order, with the paths between them](images/overview.png)](images/overview.png)

Each client app has its own lane, left to right: the client, its proxy listener (`:8877` for Claude Code,
`:8878` for Codex), headroom, and that client's provider (Anthropic or OpenAI). An animated request travels the lane
each client uses now, lighting up the cards it passes through. The dashed lines around the shared cards are the
fallbacks: the proxy straight to the provider when headroom is down, and the client straight to its provider when it
is not routed or the proxy is down. See [the request path](user-guide.md#overview-the-request-path).

| Area | What it tells you | What to do |
|---|---|---|
| Claude Code, Codex | Whether the client is routed through the proxy, and which tools are active in it (green) or not (grey) | Switch a client on, then start a new client session to use the settings |
| Proxy (mitmproxy or built in) | Whether [the proxy you chose](user-guide.md#which-proxy-to-use) is listening, and whether its service matches the current configuration | Install or set up on first use; Apply when outdated; Logs for diagnostics |
| Compressor (headroom) | Whether headroom answers and whether this app manages it | Start the app-managed service; an external service is reported and left alone |
| Anthropic, OpenAI | Each client's provider, and which path that client's requests take | Nothing; it follows the other cards |
| Restart / Stop / Remove | Controls for that service | Stop removes client routing before stopping the proxy. Remove also deletes the service unit |

The proxy uses port **8877** for Claude Code and **8878** for Codex by default. headroom normally uses **6767**.
If headroom is unavailable, the proxy forwards directly to the provider without compression.

## Savings: inspect headroom's work

[![Savings tab: token and dollar totals, daily savings graph and recent requests](images/savings.png)](images/savings.png)

- **Tokens saved** is the lifetime reduction reported by headroom. **Saved by compression** and **saved by cache**
  are distinct estimates: cache savings are not extra compression.
- **Current session** covers the current headroom process; restarting it may reset session figures.
- The bars show tokens saved per day, for up to 14 days. Hover a bar for its date and count.
- **Recent requests** shows provider/model, before/after token counts and the transforms applied. Select a row
  to inspect the request and response when headroom was started with message logging enabled.

Message logging is optional because it retains prompts, code and responses. Read
[the user guide](user-guide.md#recent-requests) before enabling it.

## Tools: connect the right tool to each client

[![Tools tab: tool versions, savings, client switches, dashboard links and lifecycle actions](images/tools.png)](images/tools.png)

| Control | Meaning |
|---|---|
| Tool name and ↗ | Hover a card for its purpose; ↗ opens its official project page |
| Version badge / Update to … | Installed version and an explicitly approved update when a newer release exists |
| Shared rules | [Rules for every project](tools.md#shared-rules), kept for Claude Code, Codex and API requests |
| Claude Code / Codex switch | Connects the tool to that client; switches may install/uninstall a plugin or add/remove an MCP registration |
| set up elsewhere | A configuration the app does not manage; its switch is locked |
| Open dashboard ↗ | Opens the tool's own local web UI while it answers |
| Dashboard (CBM Lens) | Starts/stops Codebase Memory's shared daemon with its web dashboard |
| Stop / Start | Deactivates the tool, keeping its installation, where the client supports this |
| Remove from system | Removes app-managed components after confirmation; foreign installations are preserved |
| Version check | When the tool's new versions were last checked |

Tool installations are checked every minute; new tool versions every **six hours**. App self-updates have a separate
**two-hour** cadence. Commands are shown before an install, update or lifecycle action runs.

Statistics have different meanings: headroom and RTK report their own savings; Ponytail reports what sessions
used, not what it saved; Chisle reports compressed tool output; ccusage reports what you spent.
See [Tools](tools.md) for what each tool does and what its buttons change.

## API: use your subscriptions from other programs

[![API tab: the local API, its key and the three subscriptions](images/api.png)](images/api.png)

| Control | Meaning |
|---|---|
| Local API switch | Starts or stops the OpenAI-compatible API on `127.0.0.1`; it runs while the app runs |
| Docs | Swagger UI and the OpenAPI description of the API, while it runs |
| Base URL, API key | What other programs need; **Copy**, **Show**, and **New key** (the old one stops working) |
| Port | Where the API listens (8879 by default) |
| JetBrains agents | Adds Codex and Claude Agent that answer through the API to JetBrains AI Assistant and, when installed, JetBrains AIR (desktop only); see [JetBrains AI Assistant](api.md#coding-agents-claude-code-codex-jetbrains-ai-assistant-and-air) |
| Audio | Speech-to-text and text-to-speech for the API: **Answered by** the local engine (Whisper: **Model**, **Runs on** CPU or NVIDIA GPU, **CPU threads**; Piper: **Voice**; each downloaded after a confirmation) or VoiceStudioRed (**Address**, **API key**), and the **Language** for every request; see [Audio](api.md#audio-speech-to-text-and-text-to-speech) |
| Agents' vault | Accounts from a separate Bitwarden or Vaultwarden login that agents use over MCP without seeing the passwords: the login, its state, and buttons that add it to Claude Code and Codex or copy the settings. **Agents may add and change accounts and SSH keys** lets them edit it, **…without asking for approval** also without your confirmation of new names and addresses; both are off at first. **Give the vault to API requests** lets the agents that answer the API use it. **MCP servers for API requests** gives them the servers connected on the Tools tab. See [Agents' vault](agent-vault.md) |
| Subscription cards | Claude Code, Codex CLI and Gemini CLI: installed version, login state and the models the API accepts |
| Login | **Your own login** (what the tool uses for you) or **The app's login** (a separate account) |
| Log in / Log out | For the app's login: a link to open and, for Claude and Gemini, a code to paste back |
| Install | Installs a missing tool with npm into `~/.local` after a confirmation |
| Model settings | Default model and reasoning level for each subscription; for Codex also verbosity and Fast. Used for CLI requests; see [Model settings](api.md#model-settings) |

See [Local API](api.md) for the models, the limits and examples.

## Requests: what goes through the API and the agents

[![Requests showing a streamed Claude reply and a model list](images/requests.png)](images/requests.png)

For native Claude streams, **Answered by** shows the direct route and the reported model. A dash means the field is unavailable. Listing models uses no inference tokens. Counting tokens returns only the input count.

| Control | Meaning |
|---|---|
| Requests to the local API | Off by default. While on, the tab lists the latest requests to the API (last 10 minutes, at most 100), refreshed every 2 seconds; turning it off forgets them |
| Claude Code and Codex | The same for what the agents themselves send, with limits of its own. Needs [the built-in proxy](user-guide.md#which-proxy-to-use); see [Requests of the agents](user-guide.md#requests-of-the-agents) |
| Table | Time, client, endpoint, model asked, the subscription and model that answered it (proxy or direct), status, time taken, tokens in and out |
| Row | Click for the request and the response, plus the functions offered and called |
| Format and colour JSON | Indents and colours the bodies; off shows them as they came |
| Text with line breaks | Shows the text inside JSON strings with real line breaks |
| Show | All requests, or only those of the local API, Claude Code or Codex |

Kept in memory only; see [Request log](api.md#request-log).

## Settings: app updates and connection settings

[![Settings tab: application update preferences and the proxy, Codex and headroom connection settings](images/settings.png)](images/settings.png)

- **App updates** shows the running app version, last check, and automatic-check/download switches. A downloaded
  release offers **Update and restart**. Development/unpacked builds disable installation. The server build's web
  interface has no App updates section: it is updated by moving to a newer image.
- **Proxy port**, **Codex port** and **headroom URL** describe the local request path. Saving a port change updates
  client routing and restarts the managed proxy.
- **Check interval** and **Restore proxy settings** control periodic client configuration checks and repair.
- **Start at login** starts the app hidden in the tray.
- **Save** applies the settings form. App-update switches above it are saved immediately.

### headroom options further down the page

[Open the full Settings screenshot](images/settings-full.png) to see the remaining controls.

headroom options configure compression mode, context retrieval, compressors, rate limits, budget, cache, transport
and request-body logging. Defaults add no extra flags. Changes restart the headroom service managed by this app;
settings cannot change an externally managed headroom. See the [option reference](user-guide.md#headroom-options).

## Errors and progress

Errors and the install log remain visible across tabs. Switching tabs does not cancel a tool operation. Closing the
window hides it to the tray; use **Quit** in the tray menu to exit the application.
