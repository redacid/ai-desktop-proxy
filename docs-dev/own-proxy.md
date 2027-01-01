# Design: the app's own proxy

Written on 2027-01-01. Stages 1 to 3 are built: it is the only proxy, and it can log the agents' requests. It replaced
`mitmdump` and its addon `cdp_addon.py`, so that the app sees the agents' requests and can later hand them to another
agent. Why, and what failover needs, is in the [project plan](roadmap.md#own-proxy-and-failover-for-agents).

## What it does

Two listeners on 127.0.0.1, on the ports used today:

| Listener | Client | Behaviour |
|---|---|---|
| Proxy port (8877) | Claude Code, by `HTTPS_PROXY` | `CONNECT api.anthropic.com:443` is decrypted with a certificate of ours. Any other host is a plain tunnel the proxy does not look into. A request without `CONNECT` gets 405 |
| Codex port (8878) | Codex, by `openai_base_url` | Plain HTTP and WebSocket. Only `Host` 127.0.0.1 or localhost |

Where a request goes: to headroom while its health check
answers, otherwise to `api.anthropic.com`, to `chatgpt.com/backend-api/codex` for a ChatGPT login, or to
`api.openai.com`. One thing is new: when headroom refuses the connection, the request goes straight to the provider at
once, not after the next health check.

## Choices

**In the app's main process**, not a service or a child process. It is to live as long as the app, and the log and
failover need its data. Bodies are streamed through; reading them for the log works on a copy and can never fail a
request.

**No new dependency.**
- Certificates: an X.509 certificate is a few nested fields signed with `node:crypto`, about 40 lines. The prototype's
  pass `openssl verify -x509_strict`, and both Node and Claude Code accept them.
- WebSocket: bytes are passed on as they come. `Sec-WebSocket-Extensions` is removed from the handshake, so frames are
  not compressed and a small reader is enough for the log. The price is larger uploads.

**A certificate authority of our own** in `<userData>/proxy-ca/`, the key readable by the user only. A name constraint
limits it to `api.anthropic.com`, so a stolen key is of no use for other sites; mitmproxy's has no such limit. The
server certificate is made at each start and kept in memory.

**HTTP/1.1 only** towards the clients, which both agents accept.

## Starting, closing, crashing

The order stays: the proxy first on the way up, the clients first on the way down.

- **Quit:** `before-quit` holds the quit until `ClientManager.suspendAll()`
  has taken our settings out of the clients and the listeners are closed. The next start puts them back.
- **Open sessions** read the proxy's address when they start, so they lose their connection when the app quits. Quit,
  Stop, an app update and a port change ask first when a client has a connection open or Codex has used its port since the app started: an idle Codex
  session would send its login to whoever takes the port. Nothing holds the port after the app, so this stays a warning.
- **App update:** the restart waits for requests being answered, up to a limit. Sessions then retry by themselves.
- **Crash:** `guard.js`, a small process next to the desktop app, sees its stdin end and takes the clients off the
  proxy, trying every 5 s until it works or the app runs again; the next start puts them back. It ignores the signals that end a session, as only the app's end counts.
- **Power cut:** the clients' config still names the proxy. New sessions fail until the app starts, and it starts at
  login only if that is turned on; Settings says so.
- **Port taken:** as today, name the process and ask.

The server build runs the proxy in its own process as well; `Supervisor` then only runs headroom, and the image no longer
installs mitmproxy.

## Log of the agents' requests

On the Requests tab, next to the requests to the local API, with a filter by source.

- A switch of its own, off by default, as sessions hold code and secrets. The card says so.
- In memory only, with the limits of today's log: the last 10 minutes, at most 100 entries, bodies cut at 256 KiB. The tab
  gets the list without bodies and asks for those of an opened row, as it refreshes every 2 seconds.
- Model requests only (`/v1/messages`, `/v1/responses` over HTTP or WebSocket). Each `response.create` on a WebSocket is
  one entry. Headers are not kept, so no login token is either.
- An entry tells client, model, route (headroom or direct), status, time, tokens, and functions called.
- Agents send only what is new after the first request. An entry that continues another shows that and links to it, by
  `previous_message_id` or `previous_response_id`.

## Code

| File | Responsibility |
|---|---|
| `proxy/ca.ts` | Make, store and load the authority; make the server certificate |
| `proxy/route.ts` | Where a request goes |
| `proxy/server.ts` | The two listeners, tunnels, streaming, WebSocket |
| `proxy/tap.ts` | Reads copies of bodies, events and frames into log entries and usage |
| `proxy/manager.ts` | Start, stop and state, over `server.ts` |
| `proxy/retire.ts` | Removes the mitmproxy service of older versions |
| `guard.ts` | Takes the clients off the proxy when the app dies |

`ownsPort()` becomes "our own server is listening". The agents have a `RequestLog` of their own, so that they do not push
the API's requests out; entries have a source field.

## Moving from mitmproxy

0.3.0 and 0.3.1 offered the proxy as a choice next to mitmproxy. Since then the first start moves an installation over,
without asking, as there is nothing left to choose:

1. Take the clients off the proxy. If one cannot be taken off, stop here; the Proxy card says why, and **Start** or the
   next start of the app tries again.
2. Stop and delete `ai-desktop-proxy.service` (and `claude-desktop-proxy.service`) and `cdp_addon.py`. mitmproxy and
   `~/.mitmproxy` stay, as the app may not be their only user.
3. Start the proxy on the same ports.
4. Put the clients back, now with the new authority in `NODE_EXTRA_CA_CERTS`, and show a notification.

Claude Code sessions open at that moment know only the old authority and have to be restarted.

## Stages

1. The proxy, as a choice in Settings, with quitting and switching done safely. **Done.**
2. The log of the agents' requests. **Done.**
3. The only proxy; mitmproxy leaves the code, the image and the documentation. **Done.**
4. Failover, with a design of its own.

## Tests

With fake upstreams on local ports, no network: certificates against `X509Certificate`; the addon's routing cases;
streamed answers arrive piece by piece; a client that hangs up stops the upstream request; an upstream that dies gives
502 or ends the answer; large uploads do not pile up in memory; WebSocket frames split at any byte; a tunnel to another
host stays unread; the log never holds a token; quitting waits for the clients.

By hand, still to do in part: Claude Code and Codex, command line and desktop, with Remote Control, long sessions, and the
server image.

## What the prototype showed

About 100 lines, run on the Electron engine of the installed app (45.2.1) with Claude Code 2.1.358 and Codex 0.163.0,
both directly and through headroom:

- Claude Code finished tasks with several tool calls. Its `/api/` requests (settings, skills, connectors) also got 200,
  which a base URL loses.
- Codex did the same over WebSocket, with usage and limits readable from the frames.
- A `previous_response_not_found` put into Codex's WebSocket made it reconnect and send everything again (28 KB became
  87 KB), and the task finished. Claude Code does the same over HTTP.
- The process took about 120 MB of memory, most of it the engine the app runs anyway.

Not tried: cancelling, very large bodies, long sessions, the desktop apps, Remote Control, the server image.
