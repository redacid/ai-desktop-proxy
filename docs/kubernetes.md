# Kubernetes and containers

AI Desktop Proxy also comes as a container image, so the [local API](api.md) can run on a server or in a
Kubernetes cluster and answer for a team's tools from the subscriptions logged in there. The container runs the
**server build** of the app: the same tabs in your browser instead of a desktop window, no tray, and no clients to
route (Claude Code and Codex on your own computer keep using the desktop app).

!!! warning
    Subscriptions are meant for one person. Sharing one through a server may break the provider's terms or hit
    its limits quickly. Keep the API for your own tools, behind its key and, ideally, inside a private network.

## What runs in the container

| Part | Where | Notes |
|---|---|---|
| Web interface | port 8080 | The app's tabs: Overview, Savings, API, Requests, Settings. Needs a sign-in (below) |
| Local API | port 8879 | OpenAI-compatible, bearer key from the API tab |
| Claude Code, Codex CLI, Gemini CLI | in the image | The programs the API runs for each request |
| mitmproxy and headroom | installed from the Overview tab | Optional; installed into the data volume, so they survive restarts |

Everything the app keeps lives in one volume mounted at `/data`, the container's home directory: settings and the
API key, the subscriptions' logins, mitmproxy's certificate and the installed mitmproxy and headroom. Losing it
means logging in again and getting a new API key.

The image is `ghcr.io/redacid/ai-desktop-proxy:<version>` (and `:latest`), published with every release.
Update by moving to a newer image; the web interface has no App updates section, since the app lives in the image, not on the volume.

## Install with Helm

The chart is published as an OCI artifact next to the image:

```bash
helm install adp oci://ghcr.io/redacid/charts/ai-desktop-proxy --namespace ai --create-namespace
```

Without other values this creates the Deployment (one pod), a 10 GiB volume, two Services (`adp-ai-desktop-proxy-web`
and `adp-ai-desktop-proxy-api`) and a Secret with a random password for the web interface. The commands to
reach it and read the password are printed after the install. Without an ingress, use a port-forward:

```bash
kubectl -n ai port-forward svc/adp-ai-desktop-proxy-web 8080:8080
```

```bash
kubectl -n ai get secret adp-ai-desktop-proxy-web -o jsonpath='{.data.password}' | base64 -d; echo
```

### With ingresses

The web interface and the API each get their own Ingress, so they can have different host names, TLS and access
rules. For example, with ingress-nginx and cert-manager:

```yaml
web:
  ingress:
    enabled: true
    className: nginx
    annotations:
      cert-manager.io/cluster-issuer: letsencrypt
      nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
    hosts:
      - host: proxy.example.com
        paths: [{ path: /, pathType: Prefix }]
    tls:
      - secretName: proxy-example-com-tls
        hosts: [proxy.example.com]
api:
  ingress:
    enabled: true
    className: nginx
    annotations:
      cert-manager.io/cluster-issuer: letsencrypt
      nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
      nginx.ingress.kubernetes.io/proxy-body-size: 32m
    hosts:
      - host: api.example.com
        paths: [{ path: /, pathType: Prefix }]
    tls:
      - secretName: api-example-com-tls
        hosts: [api.example.com]
```

```bash
helm upgrade --install adp oci://ghcr.io/redacid/charts/ai-desktop-proxy -n ai -f values.yaml
```

The long read timeout keeps long answers and the interface's live updates from being cut off; the body size makes
room for images.

### Settings

| Value | Default | What |
|---|---|---|
| `image.tag` | the chart's version | Image version |
| `web.auth.enabled` | `true` | The interface's own password sign-in |
| `web.auth.existingSecret` | empty | Use your own Secret (key `web.auth.secretKey`, default `password`) instead of the generated one |
| `web.auth.password` | empty | Password for the generated Secret; empty makes a random one, kept across upgrades |
| `web.ingress.*`, `api.ingress.*` | off | Ingress for the interface and for the API: `className`, `annotations`, `hosts`, `tls` |
| `web.service.*`, `api.service.*` | ClusterIP 8080 / 8879 | Service type, port and annotations |
| `api.port` | `8879` | The port the app's API listens on; keep it equal to the port on the API tab |
| `api.allowedHosts`, `web.allowedHosts` | empty | More host names the API or the web interface accepts (see below) |
| `api.publicUrl` | first API ingress host | The address shown on the API tab |
| `persistence.size` / `storageClass` / `existingClaim` | `10Gi` / default / empty | The data volume |
| `resources` | 256 MiB requested, 4 GiB limit | Each request runs a CLI process, up to four at once; headroom needs more |
| `vault.enabled`, `vault.url`, `vault.existingSecret`, `vault.write`, `vault.autoApprove`, `vault.apiRequests` | off | The [agents' vault](agent-vault.md#in-kubernetes): accounts agents use without seeing the passwords |
| `extraEnv` | empty | More environment variables, for example `HTTPS_PROXY` for a corporate proxy |

The volume carries `helm.sh/resource-policy: keep`: `helm uninstall` leaves it, with the logins in it. Delete
the PersistentVolumeClaim yourself when you no longer need them.

## First steps in the web interface

1. Sign in with the password.
2. On the **API** tab, log each subscription in. In the container every subscription uses **the app's login**,
   kept in the volume. The login works as on the desktop: open the link, sign in, and paste the code back into
   the tab (Codex shows a code to enter on its page instead).
3. Copy the **Base URL** and **API key** into your tool.
4. Optional: on **Overview**, install mitmproxy and headroom to compress the API's requests, as on the desktop.
   Instead of mitmproxy you can choose **Built in (new)** in **Settings → Proxy**, which needs no installation.
   The app asks for confirmation in the browser before installing anything. Overview then shows Claude Code and
   Codex as the clients: the tools the API runs, marked **routed** while the proxy carries their requests and
   **direct** while it is down. There is no switch: the API always uses the proxy when it runs.

Confirmations that the desktop shows as dialogs appear in the browser tab. When no tab is open, anything that needs
a confirmation is cancelled rather than run.

## Signing in to the web interface

The web interface can install programs and log subscriptions in and out, so it is never open by default. The app
signs users in itself with the password from the Secret (a session cookie lasts seven days; **Sign out** ends it).
This works with any ingress controller and also protects the interface inside the cluster and through
`kubectl port-forward`.

To put your own single sign-on in front, for example oauth2-proxy, add its annotations to `web.ingress.annotations`
and keep the app's password as a second step. Only if your sign-on is the one way in, and nothing else in the
cluster can reach the web Service (a NetworkPolicy, for example), set `web.auth.enabled=false`.

## Which host names the API answers

On the desktop the API answers only requests addressed to `127.0.0.1` or `localhost`, so a web page cannot reach it
by pointing its own domain at your computer. The container keeps that rule and adds exactly the names it is
reached by: the API ingress hosts, the API Service's names inside the cluster
(`adp-ai-desktop-proxy-api`, `adp-ai-desktop-proxy-api.ai`, `…ai.svc`, `…ai.svc.cluster.local`) and
`api.allowedHosts`. Requests with any other `Host` get `421`. Every request still needs the API key.

The web interface follows the same rule with its own names: `127.0.0.1` and `localhost` (for a port-forward), the
web ingress hosts, the web Service's names and `web.allowedHosts`.

From other pods in the cluster, use `http://adp-ai-desktop-proxy-api.ai.svc:8879/v1`.

## Without Kubernetes

The image runs on its own as well:

```bash
docker run -d --name ai-desktop-proxy -p 127.0.0.1:8080:8080 -p 127.0.0.1:8879:8879 \
  -v ai-desktop-proxy:/data -e ADP_WEB_PASSWORD='a-long-random-password' \
  ghcr.io/redacid/ai-desktop-proxy:latest
```

| Variable | Default | What |
|---|---|---|
| `ADP_WEB_PASSWORD` / `ADP_WEB_PASSWORD_FILE` | required | The web interface's password, or a file holding it |
| `ADP_WEB_AUTH` | | `none` turns the sign-in off (only behind something that signs users in) |
| `ADP_WEB_HOST`, `ADP_WEB_PORT` | `0.0.0.0`, `8080` | Where the interface listens |
| `ADP_WEB_ALLOWED_HOSTS` | empty | Comma-separated host names the interface accepts besides `127.0.0.1` and `localhost` |
| `ADP_API_HOST` | `0.0.0.0` in the image | Where the API listens (its port is set on the API tab) |
| `ADP_API_ALLOWED_HOSTS` | empty | Comma-separated host names the API accepts besides `127.0.0.1` and `localhost` |
| `ADP_API_PUBLIC_URL` | empty | The API's address shown on the API tab |

## Limits

- One pod only: the volume is written by one app at a time.
- The Tools tab offers [Shared rules](tools.md#shared-rules), MarkItDown, Context7 and Basic Memory (notes in `/data/basic-memory`), for the Claude Code and Codex in the container and, with **MCP servers for API requests**
  on the API tab, [for API requests](tools.md#mcp-servers-for-api-requests). MarkItDown and Basic Memory each download about 0.6 GB into the volume. The other tools need a desktop or a project folder.
- Routing the client configs of Claude Code and Codex, start at login and app updates are desktop features and are
  not in the container.
- The CLI route cannot relay Auto mode checks. Use the native Claude route with eligible credentials; see
  [Claude Code in auto mode](api.md#claude-code-in-auto-mode).
- Gemini CLI's login is interactive and may change with new Gemini CLI versions; Claude Code and Codex logins work
  the same as on the desktop.
