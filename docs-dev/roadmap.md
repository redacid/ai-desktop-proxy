# Project plan

## Own proxy and failover for agents

Direction set on 2027-01-01. The proxy comes first, as failover needs it: [own-proxy.md](own-proxy.md) has its design
and stages, of which the first two are built. Failover is not designed yet.

### Own proxy instead of mitmproxy

Decided:

- The app runs a proxy of its own in place of `mitmdump` and `cdp_addon.py`. It does not work while the app is closed.
- It sees the agents' requests, also over WebSocket, so the app can show them in its log. Today that log only has
  requests to the local API.

### Failover to another agent

Decided:

- When an agent's subscription limit is used up, its requests go to another agent without the user doing anything.
- It is an option chosen for each agent in the app.
- It works for the local API and for the agents' own command-line and desktop apps.

To build on: the local API already takes Anthropic Messages and OpenAI Responses, with tools, and answers either with
the Claude or the Codex subscription by running that agent's own program. A refused request could be handed to it.

To settle:

- Switch only before an answer has begun, and stay on the other agent until the reset, so a session does not go back
  and forth.
- What a session loses: the other agent cannot read the first one's hidden reasoning, its prompt cache starts empty,
  and long sessions may not fit its context. Tools the provider runs itself, such as web search, need a match.
- Which model stands in for which, and what happens when both limits are used up.
- The user should see in the app, and in the log, that another agent is answering. Code then goes to another provider,
  so the option is off until chosen.
- Terms. Anthropic does not let third-party developers route requests through subscription plans on behalf of their
  users, and allows a user's own login in the unmodified Claude Code. Answering by running that program with the
  user's login is the closest to this, but the text does not settle it. OpenAI's terms have not been read.

### Findings

Checked on 2027-01-01 with Claude Code 2.1.358 and Codex 0.163.0. Most of this is undocumented and can change with
any release.

- **Claude Code needs `HTTPS_PROXY`, not a base URL.** With `ANTHROPIC_BASE_URL` on another host it still answers, but
  a real run no longer asked for the account's connectors, skills, plugins and settings, and the documentation says
  Remote Control is off. So the proxy has to issue certificates for `api.anthropic.com`. Codex keeps its base URL.
- **Requests do not hold the whole conversation.** Claude Code sends `thread: {type: "create"}` with everything and then
  `{type: "continue", previous_message_id}` with only what is new: 105 KB, then 14 KB and 7 KB, without the tool
  definitions. Codex does the same over WebSocket with `previous_response_id`. Another agent cannot answer these, and
  the log would show pieces.
- **Both send everything again when asked.** When the test proxy refused a `continue` with 404 or 400
  (`thread_not_found`), Claude Code repeated the turn as a `create` with all messages and finished normally. Codex did
  the same after `previous_response_not_found` over WebSocket. So failover can refuse the first such request and hand
  the full one to the other agent.
- **Claude's limit:** every answer carries `anthropic-ratelimit-unified-status`, with use and reset time for the 5-hour
  and 7-day windows. By the documentation a used-up plan is a 429 with these headers; a 429 without them is a
  passing throttle. The `overage` headers tell whether paid extra usage would take over. No real refusal was seen.
- **Codex's limit:** a 429 whose `error.type` is `usage_limit_reached`, with `resets_at`; over WebSocket an event
  `{"type": "error", "status": 429, ...}` with the same error. `x-codex-primary-*` and `x-codex-secondary-*` headers
  and `codex.rate_limits` events give the use before that. Taken from the source, no real refusal was seen.

## RTK and Ponytail integration

Implemented: independent presence checks; per-client official Ponytail plugin installation; verified,
app-managed RTK installation and explicit native hook connection; six-hour durable release checks for
headroom, RTK and Ponytail; approval before all installs, updates and hook configuration. See the user guide.

Deferred: RTK savings/recall UI, richer connection-state inspection, Ponytail mode controls/Board integration,
and controlled comparisons with headroom. Keep savings from different stages separate; do not add their
percentages or estimated dollar amounts. RTK's API-proxy daemon is not enabled by this integration.

## Headroom integration

Deferred backlog from the integration review on 2026-10-31. Check endpoint and flag support against the installed runtime before implementation; package metadata currently reports 0.40.0, while integration comments refer to 0.42.

### First stage: visibility and compatibility

- Detect supported endpoints and flags, show the runtime version and effective settings, and gracefully handle unavailable features. Keep externally managed headroom read-only.
- Verify that the "disable ML" setting fully disables Kompress, including the installed CLI's `--disable-kompress-fallback` behavior.
- Add diagnostics from `/stats`: failed requests, rate limits attributed to headroom or the upstream provider, request latency, time to first byte, and compression overhead.
- Show provider quotas and reset times from `/quota` and `/subscription-window` when available. Distinguish unavailable, stale, and current data; subscription dollar estimates are not actual billing savings.
- Extend savings views with model and project breakdowns, day/week/month periods, and CSV export from `/stats-history`.
- Show new-input savings alongside whole-context savings, preserving headroom's matching numerator and denominator and its handling of missing provider usage data.

### Second stage: inspection and tuning

- Add a CCR inspector using `/v1/retrieve/stats` and `/v1/retrieve/{hash}`: store statistics, recent retrievals, and on-demand original content, including expired or missing entries.
- Expose savings profiles (`coding`, `balanced`, `agent-90`, `general`) and relevant environment settings: protection of user messages, recent turns and short shell outputs, plus per-provider Kompress overrides. Make profile, environment and explicit flag precedence clear.
- Compare settings on a selected recorded request through `POST /v1/compress`, showing before/after content, token counts and compression time without requesting a provider completion. Verify supported modes and retrieval behavior; compression ratios alone do not establish answer quality.

### Later: persistent memory and learning

- Evaluate `--memory` and `--learn` only after establishing reliable project identity and isolation for traffic through the shared service.
- Account for Anthropic cache-mode restrictions on automatic memory injection, document storage locations and lifecycle, and keep activation explicit.

### Implementation requirements

- Preserve the invariants in [architecture.md](architecture.md), declare IPC additions in `src/shared/ipc.ts`, and keep renderer access mediated by the main process.
- Add tests with fixtures, temporary directories and injected dependencies; do not use the real home directory, systemd or network in tests.
- Update the user guide, architecture/development documentation as applicable, and README status with each implementation change.

### References

- [Headroom proxy and configuration](https://docs.headroomlabs.ai/docs/proxy)
- [Metrics and monitoring](https://docs.headroomlabs.ai/docs/metrics)
- [Persistent memory](https://docs.headroomlabs.ai/docs/memory)
