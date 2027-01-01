# Changelog

## 0.4.0 — 2027-01-01

Changes since 0.3.1.

- Replace mitmproxy with the app's own proxy (#34) (89c528b)

## 0.3.1 — 2027-01-01

Changes since 0.3.0.

- Show the agents' own requests on the Requests tab (#33) (54aeb9d)

## 0.3.0 — 2027-01-01

Changes since 0.2.30.

- Add a proxy built into the app as a choice (#32) (2aa1060)

## 0.2.30 — 2026-12-27

Changes since 0.2.29.

- Add shared rules and Basic Memory (#31) (074879a)
- Make the vault's address a link on its card (95a7215)

## 0.2.29 — 2026-12-25

Changes since 0.2.28.

- Give API requests the agents' vault and MCP servers (#30) (7b42a20)

## 0.2.28 — 2026-12-25

Changes since 0.2.27.

- Add the vault to the container's Claude Code and Codex (#29) (f71b3e5)

## 0.2.27 — 2026-12-25

Changes since 0.2.26.

- Add an agents' vault over MCP (#28) (5921afd)

## 0.2.26 — 2026-12-19

Changes since 0.2.25.

- Speech-to-text and text-to-speech for the local API (#27) (832d70d)

## 0.2.25 — 2026-12-17

Changes since 0.2.24.

- Translate user docs into Ukrainian (#26) (92abdf9)

## 0.2.24 — 2026-12-17

Changes since 0.2.23.

- Show native Claude model and token usage in the request log (db14cc3)
- Document review report storage conventions (afa192c)

## 0.2.23 — 2026-12-16

Changes since 0.2.22.

- Add native Anthropic forwarding for Claude Auto mode (#25) (b5cf99d)

## 0.2.22 — 2026-12-16

Changes since 0.2.21.

- Document Claude Code auto mode limits through the local API and clarify server build updates; add minikube deployment and smoke-test targets; hide desktop update controls in the server interface (6adb1e0)

## 0.2.21 — 2026-12-15

Changes since 0.2.20.

- Add an optional request log for the local API on a Requests tab (#24) (0db99a0)

## 0.2.20 — 2026-12-15

Changes since 0.2.19.

- List models in the Anthropic shape for Anthropic clients (#23) (b7bf226)

## 0.2.19 — 2026-12-15

Changes since 0.2.18.

- Add the JetBrains agents to JetBrains AIR as well (#22) (6788a37)

## 0.2.18 — 2026-12-15

Changes since 0.2.17.

- Replace Codex models the login does not offer with the default (#21) (e145b36)

## 0.2.17 — 2026-12-15

Changes since 0.2.16.

- Add JetBrains agents that answer through the local API (#20) (f79bc2e)

## 0.2.16 — 2026-12-15

Changes since 0.2.15.

- Serve Anthropic Messages and OpenAI Responses for coding agents (#19) (a9f4216)

## 0.2.15 — 2026-12-12

Changes since 0.2.14.

- Show the API's tools as clients on the server Overview (#18) (1c947e2)

## 0.2.14 — 2026-12-08

Changes since 0.2.13.

- Add per-subscription model settings to the API tab (#17) (916e9a7)

## 0.2.13 — 2026-12-07

Changes since 0.2.12.

- Run the app in containers and Kubernetes (#16) (a86df6c)

## 0.2.12 — 2026-12-03

Changes since 0.2.11.

- Restart after an update without app.relaunch() (#15) (50afe47)

## 0.2.11 — 2026-12-03

Changes since 0.2.10.

- Accept images in the local API for Claude and Codex (#14) (edaaa26)

## 0.2.10 — 2026-12-03

Changes since 0.2.9.

- Support function calling in the local API through MCP (#13) (59d605c)

## 0.2.9 — 2026-12-02

Changes since 0.2.8.

- Route local API requests through the proxy when it runs (#12) (7109f89)

## 0.2.8 — 2026-12-02

Changes since 0.2.7.

- Serve Swagger UI and an OpenAPI description for the local API (#11) (3cf1074)

## 0.2.7 — 2026-12-02

Changes since 0.2.6.

- Add a local API that answers with AI subscriptions (#10) (71f37e0)

## 0.2.6 — 2026-11-04

Changes since 0.2.5.

- Show the request path on Overview, with progress for Check now (#9) (8fa0106)

## 0.2.5 — 2026-11-02

Changes since 0.2.4.

- Make app updates visible and recoverable (#8) (5c7cfb8)
- Add the MIT license file (5b3bf01)

## 0.2.4 — 2026-11-02

Changes since 0.2.3.

- Docs/split user dev (#7) (4603e5b)

## 0.2.3 — 2026-11-02

Changes since 0.2.2.

- Add Caveman to Tools and warn about overlapping style plugins (#6) (c6f9ac8)

## 0.2.2 — 2026-11-02

Changes since 0.2.1.

- Show the installed app version (#5) (a6a5d1d)
- Add ccusage to Tools for real token use and cost (#4) (a1bc3cb)

## 0.2.1 — 2026-11-01

Changes since 0.2.0.

- Update installer script references and docs (c5219c7)
- Update installer script references to use the `main` branch instead of `feat/electron-app`. (2030222)
- Add app update functionality with auto-download, manual installation, and durable check intervals. Include self-update delivery for Electron apps and introduce tests for update flow and validation. (#2) (58fb931)

## 0.2.0 — 2026-11-01

Initial release.

- Feat/electron app (#1) (9a71072)
- Add a local proxy script for Claude Desktop API traffic and include supporting utilities and documentation (0a3fdfc)

