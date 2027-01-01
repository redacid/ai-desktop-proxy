# Local API

The **API** tab runs an OpenAI-compatible API on this computer. Other programs (scripts, editors, chat apps, anything
that can talk to the OpenAI API) send requests to it, and the app answers them with your **Claude**, **ChatGPT** or
**Gemini** subscription instead of a paid API key.

[![API tab: the local API, its key and the three subscriptions](images/api.png)](images/api.png)

## How it works

For **Claude Agent (AI Desktop Proxy)** with a Claude subscription, use the [native route](#claude-code-in-auto-mode). It sends Messages directly to Anthropic and skips compression and model settings. Check **Requests** for the result.

On the CLI route, each fresh request starts the subscription's own command-line tool once, headless, in an empty folder:

| Model | Tool | Subscription |
|---|---|---|
| `claude/…` | Claude Code (`claude -p`) | Claude Pro or Max |
| `codex/…` | Codex CLI (`codex exec`) | ChatGPT Plus, Pro, Business… |
| `gemini/…` | Gemini CLI (`gemini`) | Google account (Gemini Code Assist, Google AI plans) |

The tools run without their own tools (no reading or editing files, no shell commands, no web or browser), without
MCP servers, plugins or extensions, and without saving a session, so they only write a text answer and a prompt cannot
make them read files from this computer. Codex also runs without your `config.toml`. API keys in the app's environment (`ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, `GEMINI_API_KEY`…) are removed, so a request is never billed to an API key by accident. Claude
Code also runs without your own settings, hooks and plugins (and its `apiKeyHelper`).

While the app's proxy is running, requests go through it like your own Claude Code and Codex runs do, so they show in
its traffic and get the same handling as your own runs: Claude Code and Gemini CLI through the HTTPS proxy, Codex through its
listener. When the proxy is stopped, they go straight to the provider.

Because a tool process starts for every request, an answer takes a few seconds more than a direct API call. Up to
four requests run at the same time; more wait their turn. Requests count against your subscription's usage limits,
the same as using the tool yourself.

!!! warning "Provider terms"
    Subscriptions are meant for personal use through the providers' own apps and tools. The CLI route runs those
    official tools, but sending lots of automated requests from other programs through them may still go against a
    provider's terms or hit its limits. Use it for your own work, not as a shared service.

## Turning it on

1. Open the **API** tab and switch **Local API** on. It listens on `127.0.0.1:8879` (only this computer).
2. Check that each subscription you want shows **logged in** (see below).
3. Copy the **Base URL** and the **API key** into the other program.

The API runs while the app runs, in the tray too; quitting the app stops it. Turn it off with the same switch.

## Logins

Each subscription has a **Login** choice:

- **Your own login**: the account you logged in with when you use `claude`, `codex` or `gemini` yourself. Nothing
  else to do. To change the account, log in with the tool in a terminal. Claude Code logged in with an API key (or an
  `apiKeyHelper`) is not a subscription and shows **not logged in**.
- **The app's login**: a separate login the app keeps in `~/.config/ai-desktop-proxy/subscriptions/`, so the API can
  use another account than your own. Press **Log in**:
    - **Claude Code**: open the login page, sign in, copy the code the page shows and paste it into the app.
    - **Codex CLI**: open the login page and enter the code the app shows. The app notices by itself when you are done.
    - **Gemini CLI**: open the login page, sign in with your Google account and paste the code back.

  **Log out** removes only the app's login; your own login of the tool stays.

A tool that is not installed shows **Install**, which installs it with npm into `~/.local` after a confirmation that
shows the exact command. It needs Node.js with npm.

## Using it

Base URL `http://127.0.0.1:8879/v1`, key from the tab, sent as `Authorization: Bearer <key>`.

```bash
curl http://127.0.0.1:8879/v1/chat/completions \
  -H "Authorization: Bearer $AI_DESKTOP_PROXY_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "claude/sonnet", "messages": [{"role": "user", "content": "Hello"}]}'
```

With the OpenAI Python library:

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8879/v1", api_key="<key from the API tab>")
reply = client.chat.completions.create(model="codex", messages=[{"role": "user", "content": "Hello"}])
print(reply.choices[0].message.content)
```

| Endpoint | What |
|---|---|
| `GET /v1/models` | Models of the installed, logged-in subscriptions (in the Anthropic Models API shape when the request has an `anthropic-version` header) |
| `POST /v1/chat/completions` | An answer, at once or streamed (`"stream": true`), with function calling and images for Claude and Codex |
| `GET /docs` | Swagger UI: browse the API and try requests from the browser |
| `GET /openapi.json` | The OpenAPI 3.1 description, for code generators and API clients |

### Swagger UI and OpenAPI

While the API runs, the **Docs** row on the API tab opens `http://127.0.0.1:8879/docs` in your browser. It lists
the endpoints with their request and response schemas, grouped as OpenAI-compatible (models, chat completions) and
coding agents (Anthropic messages, OpenAI responses); the `model` field shows the models you can use right now.
Press **Authorize**, paste the API key, then **Try it out** on an endpoint to send a real request.

`http://127.0.0.1:8879/openapi.json` is the same description as OpenAPI 3.1 JSON. Import it into Postman, Insomnia
or Bruno, or generate a client from it. These two pages work without the key, since they contain no secrets; the
endpoints themselves still need it. Without the key, `openapi.json` shows example model names; with it (as
Swagger UI sends once you authorize), the models you can use right now. The Swagger UI page loads its scripts from jsDelivr (pinned version,
integrity-checked), so it needs internet access; `openapi.json` does not.

**Models.** `claude/sonnet`, `claude/opus`, `claude/haiku`; `codex/<model>` for each model Codex lists for your
account; `gemini/auto`, `gemini/pro`, `gemini/flash`, `gemini/flash-lite`. Just `claude`, `codex` or `gemini` uses
the default model set on the API tab, or else the tool's own default (for Codex, the first model it lists).

### Model settings

Each subscription card on the **API** tab has **Model settings**, used for CLI requests to that subscription:

| Setting | Tools | What it does |
|---|---|---|
| Default model | all | The model for requests that name only `claude`, `codex` or `gemini`; for Codex also for requests that name a model your login does not offer (agents in IDEs pick from their own list) |
| Reasoning | Claude Code, Codex | How much the model thinks before answering: Claude Code `low` to `max`; Codex `low` to `max` or `ultra`, as each model allows (the list follows the chosen default model) |
| Verbosity | Codex | How long answers are: `low`, `medium`, `high` |
| Fast | Codex | Codex's Fast mode: quicker answers that use more of your plan's limits |

**Tool default** leaves the tool's own choice. These are app settings: options a request sends (`reasoning_effort`,
`temperature`…) are ignored, so a program cannot change how much of your plan a request uses. A request that names a
model (`codex/gpt-…`) still gets the reasoning level, verbosity and Fast set here; when that model does not take the
reasoning level, Codex answers with an error, which the API returns.

### Function calling

Programs that act through functions (agents, CAD and editor plugins, anything that sends `tools`) work with `claude/…`
and `codex/…` models, the same way as with the OpenAI API: the answer ends with `finish_reason: "tool_calls"`, the
program runs the functions and sends the conversation again with one `role: "tool"` message per call.

Behind it, the tool gets the program's functions as its only MCP server, which the app serves itself, so the model calls
them the way it was trained to. The tool process waits while the program runs a function and carries on with the
result, so each next step takes a second or two instead of a new start. If the program does not send the results
within 10 minutes, the app stops that process; a later request then starts a new one from the whole conversation.
Functions run in the program that sent them, never on this computer by the tool. Gemini models answer requests with
`tools` with an error for now.

### Coding agents (Claude Code, Codex, JetBrains AI Assistant and AIR)

Coding agents do not use chat completions. The API also speaks the two formats they use, so an agent can run on
your subscriptions with its own tools (shell, file edits, patches):

| Format | Address | Used by |
|---|---|---|
| Anthropic Messages | `POST /v1/messages` (and `/v1/messages/count_tokens`) | Claude Code, and the Claude Agent of JetBrains IDEs and Zed |
| OpenAI Responses | `POST /v1/responses` | Codex, also as the agent of JetBrains IDEs and Zed |

The key is accepted as `Authorization: Bearer <key>` or in `x-api-key`. Agents name models their own way, so besides
`claude/…` and `codex/…` the API takes the providers' names: `claude-…` goes to Claude, `gpt-…`, `o…` and `codex-…`
to Codex, `gemini-…` to Gemini (a `[1m]` suffix is dropped). Agents always send tools, so only Claude and Codex
can answer them.

The agent keeps running its tools itself, on your computer and with its own permissions and approvals; the
subscription's tool only decides what to call, exactly as in [function calling](#function-calling).

**JetBrains AI Assistant.** For the chat, add the API in AI Assistant's model settings as an OpenAI-compatible
provider, with the base URL `http://127.0.0.1:8879/v1` and the API key.

For the agents, turn on **JetBrains agents** on the API tab. The IDE's own agents with "API Key" sign-in stay in
"Preparing" with a local provider and never send a request, so the app adds two agents of its own to
`~/.jetbrains/acp.json`, the IDE's file for custom agents. AIR inside the IDEs (2026.3 and later) reads the same
file. If the standalone **JetBrains AIR** app is installed (its folder `~/.config/JetBrains/Air` exists), the same two
agents also go into its own file, `~/.config/JetBrains/Air/acp.json`; install it after turning the switch on, then
turn the switch off and on once:

- **Codex (AI Desktop Proxy)** runs `npx --yes @agentclientprotocol/codex-acp` with a Codex configuration the app
  keeps in `~/.config/ai-desktop-proxy/jetbrains/codex`: this API as its only provider, the key, and the default
  model set for Codex on the API tab (or the first model your login offers). A model picked in the agent's menu that
  your login does not offer is replaced with that default.
- **Claude Agent (AI Desktop Proxy)** uses the Claude profile selected on the API tab. Choose a profile signed in
  with **Claude Subscription**, then open a new session of this agent and select **Auto**. The agent sends its
  own subscription credential and the local gateway key separately. Its settings, skills and sessions follow
  the selected profile. Profiles configured for another billing method should be switched to a subscription first.

Pick them in AI Assistant's or AIR's agent menu; the IDE downloads them with npx the first time. They need the app running
with the API on. The key is in each `acp.json` for Claude Agent, because it checks for one before it starts (so the app makes the files
readable by you only): turning the
switch off takes both entries out again, and a new key or port is written into them at once. The app changes only
the two entries it wrote and writes nothing over an `acp.json` it cannot parse or an agent of the same name it did
not write. JetBrains' own Claude Agent refuses a Claude Free, Pro, Max or Team login, so this is the way to run
Claude Agent on such a subscription.

**AIR's own agents through the API.** AIR can also run its built-in agents with an Anthropic API key: in
**Settings | AI | Air | Accounts**, add an **Anthropic API Key** account with the key from the API tab and, under
**Advanced Options**, the **Base URL** `http://127.0.0.1:8879/v1`. **Test Connection** reads the model list, and
the account then appears in the agent's account menu.

**Optional API billing for built-in JetBrains agents.** Set `ADP_ANTHROPIC_API_KEY` to an Anthropic Console API key in the
environment of AI Desktop Proxy and restart the app. Anyone with the local API key can then send native Claude
requests billed to that Anthropic API account. Keep using the local key in the IDE. In AIR, select the Anthropic
account configured above and a native Claude model ID (for example `claude-sonnet-4-6`). Start a new Claude
Agent session and select Auto mode. For subscription billing, select **Claude Agent (AI Desktop Proxy)** instead.
For built-in AI Assistant agents, this requires the IDE to actually send Anthropic Messages to the configured
base URL. If the agent stays in Preparing and the API request log is empty, select the ACP entry.

The gateway forwards Anthropic model discovery, Messages and token counts directly with its configured key.
Native model requests skip the CLI and compressor. Server review requires an agent that sends the classifier
request fields and an eligible Anthropic account. **Test Connection** checks discovery only.

**Claude Code** on its own, with the local key in `ADP_KEY`:

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:8879 ANTHROPIC_AUTH_TOKEN="$ADP_KEY" claude --model claude-sonnet-4-6
```

**Codex** on its own, in `~/.codex/config.toml`, with the key in the `ADP_KEY` environment variable:

```toml
model_provider = "adp"

[model_providers.adp]
name = "AI Desktop Proxy"
base_url = "http://127.0.0.1:8879/v1"
wire_api = "responses"
env_key = "ADP_KEY"
```

Answers then come from the subscription's tool in one piece per step for Codex, and streamed for Claude Code. An
agent's own extras that need the provider's servers (web search, image generation, prompt caching, reasoning
summaries) are not available this way.

#### Claude Code in Auto mode

Claude Code 2.1.278 or newer can use [server-side classifier review](https://code.claude.com/docs/en/auto-mode-classifier-billing) through the local API. Sign in to Claude Code with your Claude account first. With the local API running, set `ADP_KEY` to the key shown in its API tab and start a new session:

```bash
env -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_API_KEY \
  ANTHROPIC_BASE_URL=http://127.0.0.1:8879 \
  ANTHROPIC_CUSTOM_HEADERS="x-adp-api-key: $ADP_KEY" \
  claude --model claude-sonnet-4-6 --permission-mode auto
```

Remove any gateway credential overrides in your Claude Code settings for this session. If you previously set `CLAUDE_CODE_AUTO_MODE_SERVER=0` or `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1`, unset them before starting. In the new session, open `/status` and look for **Auto mode server: Enabled**. Anthropic controls availability by account and credential.

For the native route, send the local key in `x-adp-api-key` on `POST /v1/messages` and `POST /v1/messages/count_tokens`. Use a native `claude-…` model ID. Claude Code sends its own login token in `Authorization`, so the request uses your Claude subscription. To use Anthropic API billing instead, set `ANTHROPIC_API_KEY` for the session so Claude Code sends an Anthropic `x-api-key`. The local gateway key belongs in `x-adp-api-key` in both cases. Use HTTPS if you reach the API from another machine.

The native route sends the full JSON body to `api.anthropic.com`, including `safeguards`, and forwards `anthropic-beta` unchanged. Anthropic's HTTP status, JSON and stream events come back with the original tool-use IDs and `safeguard_results`. Anthropic returns the token count. This route skips the app's compression and model tuning. `GET /v1/models` also accepts the local key in `x-adp-api-key` and returns the app's usual model list.

With no gateway-owned Anthropic key configured, sending the local key in the usual bearer or `x-api-key` header keeps the subscription CLI route. That route uses an estimated token count and cannot relay server-side classifier verdicts.

### Images

`claude/…` and `codex/…` models also read images, sent the OpenAI way as `image_url` parts with a base64 `data:` URL
(PNG, JPEG, GIF or WebP):

```json
{"role": "user", "content": [
  {"type": "text", "text": "What is on this screenshot?"},
  {"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0KG…"}}
]}
```

The app does not download images from web addresses (`https://…`); send the image itself. A request may be up to 32 MB.
Claude Code gets the images inside its prompt; Codex gets them as files attached to the prompt, written into the
request's own temporary folder and deleted with it. Gemini models answer images with an error for now.

**CLI limits.** Audio and file parts in chat messages are refused with an error (for speech-to-text see
[Audio](#audio-speech-to-text-and-text-to-speech)). `temperature`, `max_tokens`, `reasoning_effort` and
similar options are accepted but ignored: the tools do not take them, or they are set on the API tab (see
[Model settings](#model-settings)). Claude Code streams
its answer as it writes; Codex and Gemini CLI send it in one piece at the end. Token counts come from the tools
(Gemini CLI reports none).

**Errors** come back in OpenAI's format: `401` for a wrong key or a subscription that is not logged in, `429` when
its usage limit is reached, `404` for an unknown model, `503` when the tool is not installed, `504` after 10 minutes
without an answer, `502` for anything else. The tab shows the last error.

### Audio: speech-to-text and text-to-speech

The **Audio** card on the API tab answers OpenAI's speech endpoints with one of two engines, picked under
**Answered by**:

- **Local: Whisper and Piper**: speech-to-text with Whisper and, when a **Voice** is picked, text-to-speech with
  Piper, both on this computer; described below.
- **VoiceStudioRed**: speech-to-text and text-to-speech, forwarded to
  [VoiceStudioRed](https://github.com/redacid/VoiceStudioRed)'s own OpenAI-compatible API. See
  [VoiceStudioRed](#voicestudiored).

The **Language** on the card is used for every speech-to-text request with either engine; with **Auto** the request's
language is used, or the engine detects it.

#### Local Whisper

`POST /v1/audio/transcriptions` is OpenAI's speech-to-text, answered on this computer by a local Whisper model
([faster-whisper](https://github.com/SYSTRAN/faster-whisper), run by uv). The audio never leaves the computer and no
subscription is used. It is off until you turn on **Audio** on the API tab with this engine and pick a model there; until
then the endpoint answers `404`. Turning it on (or picking another model) shows the command and downloads faster-whisper
and the model once into `~/.cache/huggingface`, after you confirm. It needs [uv](https://docs.astral.sh/uv/getting-started/installation/); without it the app offers its installation guide.

```bash
curl http://127.0.0.1:8879/v1/audio/transcriptions -H "Authorization: Bearer $KEY" \
  -F file=@note.m4a -F model=whisper-1 -F language=uk
```

- `file` (required): any format ffmpeg reads (mp3, wav, m4a, webm, ogg, flac…), up to 32 MB.
- `model` is ignored: the model chosen on the API tab answers every request. The request log shows both.
- `language` (ISO-639-1 code), `prompt`, `temperature` (0 to 1). A **Language** set on the card is used for every
  request instead; with **Auto** the request's language is used, or Whisper detects it. Detection can mistake close
  languages, such as Ukrainian for Russian, especially with the smaller models, so set the language you speak.
- `response_format`: `json` (default, `{"text": …}`), `text`, `srt`, `vtt` or `verbose_json` (language, duration,
  segments; words with `timestamp_granularities[]=word`).

Models, smallest first: `tiny`, `base`, `small` (default), `medium`, `large-v3-turbo` (accurate and still fast) and
`large-v3`. **Runs on** picks the CPU (8-bit, with **CPU threads**: 4 by default, up to all logical CPUs; more threads
finish sooner but slow the rest of the computer meanwhile) or an NVIDIA GPU (16-bit through CUDA; it needs the NVIDIA
driver, and choosing it downloads cuBLAS and cuDNN for CUDA 12, about 1 GB, after a confirmation). Other GPUs, such as
Intel or AMD ones, are not supported by faster-whisper. One recording is transcribed at a time; the rest wait. The model loads for each request, which adds a few
seconds. `POST /v1/audio/translations` is not supported.

#### Local Piper

With the local engine and a **Voice (Piper)** picked on the card, `POST /v1/audio/speech` is answered on this computer by
[Piper](https://github.com/OHF-Voice/piper1-gpl) (`piper-tts`, run by uv). Picking a voice shows the command and downloads
Piper and the voice once (20 to 120 MB, from huggingface.co/rhasspy/piper-voices) into the app's own folder, after you
confirm. The card offers the Ukrainian voices (Lada, Tetiana, Mykyta, Oleksa and a three-speaker one) and a few others.

```bash
curl http://127.0.0.1:8879/v1/audio/speech -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"model": "tts-1", "input": "Привіт!", "voice": "alloy"}' -o hello.mp3
```

- The voice set on the card speaks every request; the request's `voice` and `model` are ignored.
- `response_format`: `mp3` (default), `opus`, `aac`, `flac`, `wav` or `pcm` (24 kHz 16-bit mono). All but `wav` are
  made with ffmpeg, which must be installed.
- `speed` from 0.25 to 4. `input` up to 4096 characters. The answer is the whole file; `stream_format: "sse"` is refused.
- Texts are spoken one at a time. With no voice picked, the endpoint answers `404`.

#### VoiceStudioRed

With **VoiceStudioRed** as the engine, the app forwards `POST /v1/audio/transcriptions` and `POST /v1/audio/speech`
to VoiceStudioRed at the **Address** on the card (`http://127.0.0.1:3900` for its desktop app, or a RunPod pod's
HTTPS address), with its **API key** when it asks for one. Nothing is downloaded or installed; VoiceStudioRed must be
running. The request goes on as it came, with two changes: `model` becomes `whisper-1` or `tts-1`, VoiceStudioRed's
aliases for the speech-to-text and text-to-speech engines active in it (pick engines, models and voices in
VoiceStudioRed), and the card's **Language** replaces the request's. The answer comes back as VoiceStudioRed sends it.

```bash
curl http://127.0.0.1:8879/v1/audio/speech -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"input": "Привіт!", "voice": "default", "response_format": "mp3"}' -o hello.mp3
```

`voice` is a VoiceStudioRed voice profile (id or name), `default`, or an OpenAI voice name it maps. When VoiceStudioRed
does not answer, the API returns `502`; its own errors (no model installed, unknown voice) come back with its status.
The request log shows audio answers by type and size.

### Request log

Turn on **Requests to the local API** on the **Requests** tab to see what goes through the API. Each row is one request:
its time, the client (from its User-Agent), the endpoint, the model it asked for, which subscription and model
answered it (after the default model from the API tab and the Codex fallback) and whether that tool's own traffic
went through the proxy or direct, the status, how long it took and the tokens in and out. Click a row for the
request body and what was sent back (for a streamed answer, the events as they went out). Bodies over 256 KiB are cut.

Native Claude responses show the direct route and the model and usage reported by Anthropic, including streamed answers. Missing counts appear as a dash. Model listing has no inference usage, and token counting reports only input tokens.

Two checkboxes above the table change only how bodies look, and are remembered by the window:

- **Format and colour JSON** (on by default) indents JSON and colours keys, strings, numbers and `true`/`false`/`null`;
  each `data:` event of a streamed answer is formatted on its own. Off shows the bodies exactly as they came.
- **Text with line breaks** (on by default) shows the text inside JSON strings, such as prompts and system
  instructions, with real line breaks instead of `\n` escapes, indented under the line it starts on.

A body cut at 256 KiB is formatted up to the cut.

The log is kept in memory only, for the last 10 minutes and at most 100 requests, and is never written to disk;
turning the switch off forgets it. It is off by default, because the bodies hold your prompts, code and answers.
Headers are not kept, so the API key never appears in it. Requests for the docs and the tools' own calls back to
the API for function calling are not listed.

## Security

The API listens on `127.0.0.1` only, and every request needs the key, because any program or user on this computer
can reach the port. Requests must be addressed to `127.0.0.1`, `localhost` or `[::1]` with the API's port; others
get `421`, so a web page cannot reach the API by pointing its own domain at this computer. **New key** makes a new one; programs using the old key stop working. The key is stored in
`~/.config/ai-desktop-proxy/state.json`.

In a [container](kubernetes.md) the API also listens on the pod's network and accepts the host names of its ingress
and Service; every other name still gets `421`.

The [agents' vault](agent-vault.md) at `/mcp/vault` has a key of its own: the API key does not open it. **Give the
vault to API requests** on its card changes that: the Claude Code or Codex run that answers a request can then use the vault.
