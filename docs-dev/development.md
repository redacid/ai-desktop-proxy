# Development

## Setup

Linux, Node.js 22+, npm, Python 3 (addon tests). `make` with no target lists every target.

| Target | What |
|---|---|
| `make install` | npm dependencies (`npm ci` with a lockfile) and the Electron binary, even with npm `ignore-scripts` |
| `make dev` | electron-vite dev mode with hot reload |
| `make build` | Build main, preload and renderer into `out/` |
| `make run` / `make run-hidden` | Build, then start (window / tray only) |
| `make typecheck` | `tsc` for the node and web projects |
| `make test` | vitest unit tests (`src/**/*.test.ts`) |
| `make test-addon` | Python tests for the mitmproxy addon (no mitmproxy needed) |
| `make check` | typecheck + test + test-addon: run before every commit |
| `make dist`, `dist-appimage`, `dist-deb` | electron-builder packages into `dist/`; default targets: AppImage, deb, rpm |
| `make run-server` | Build, then start the server build on 127.0.0.1:8080 with `HOME=.server-home/` (set `ADP_WEB_PASSWORD`) |
| `make image` | Build the container image (`IMAGE=…` to rename) |
| `make chart-lint` | `helm lint --strict` and `helm template` for `charts/ai-desktop-proxy` |
| `make minikube-check` | Build the image, load it into minikube, install the chart and smoke-test it (see below) |
| `make minikube-forward`, `minikube-logs`, `minikube-clean` | Reach the minikube release on 127.0.0.1:8080/8879, follow its logs, remove it |
| `make icons` | Regenerate every icon (SVG sources and PNGs) from `scripts/icons.mjs` |
| `make clean`, `make distclean` | Remove `out/` and `dist/`; also `node_modules` |

## Layout

```
src/shared/ipc.ts       IPC contract and every type crossing it
src/main/               main process (see docs-dev/architecture.md)
src/preload/            window.api over contextBridge
src/renderer/           React UI (App.tsx, RecentRequests.tsx, messages.ts, styles.css)
resources/              icons and the mitmproxy addon (shipped as extraResources)
  icon.png, icons/      app icon: 512 px and the NxN.png set electron-builder uses for Linux
  tray/                 tray icons per health (22 px + @2x, plus 16/24/32 sizes) and busy-N animation frames
  icon-src/             generated SVG sources, static and animated (SMIL)
scripts/icons.mjs       icon generator
examples/               sample headroom /stats-history and /transformations/feed responses used by tests
legacy/                 original cdp.sh + settings_env.py, reference only
charts/ai-desktop-proxy Helm chart for the server build
Dockerfile              container image of the server build (headless.js, the three CLIs, uv)
docs/                   user documentation, published to GitHub Pages
docs-dev/               architecture, roadmap and this file; not published
```

## Tests

Unit tests sit next to the code (`*.test.ts`). They use temporary directories and injected runners, so they never
touch your real `~/.claude`, systemd or network:

- `ClaudeCodeAdapter`: symlinks, file mode, Unicode, `NO_PROXY` merge, conflicts, broken JSON, port moves.
- `CodexAdapter`: byte-exact round trip with comments, old-port moves, foreign `openai_base_url` and `model_provider`,
  broken TOML, hand-edited lines, symlinks.
- `cdp_addon.py` `plan()`: Codex to headroom, fallback to api.openai.com or chatgpt.com, Claude routes unchanged.
- `ClientManager`: enable refused without proxy, auto-restore, failsafe, suspend/resume.
- `ProxyManager`/`HeadroomService` pieces: unit rendering and quoting, outdated/legacy detection, port owner.
- `parseStatsHistory` against `examples/headroom-stats.json`; `parseFeed`/`detailFromFeed` and the renderer's
  `messages.ts` against `examples/headroom-feed.json`.
- Subscription API: `cli.ts` against small Node stand-in programs (streaming, cancel, timeout, missing tool),
  `logins.ts` with an injected runner and spawner (login status per tool and login choice, a login with a pasted code,
  Gemini's pseudo-terminal wrapper), and `server.ts` on port 0 with a fake answer function (key check, models, JSON and
  SSE answers, error mapping). No test runs a real CLI; try one by hand with the API tab and `curl`.
- `ToolManager`: injected registry requests, command runners, clock, client discovery and headroom lifecycle;
  temporary roots for cache, binaries and symlinks. Covers approval cancellation, six-hour persistence/backoff,
  per-client plugin detection, native command plans, source conflicts, external/stopped services, checksum
  failure, archive entry restrictions and preserving a working binary on failed verification.

## Tool integrations

`src/main/integrations/tools.ts` manages package/plugin presence and updates independently of API routing.
Add any new IPC types/channels to `src/shared/ipc.ts`; UI lives in `src/renderer/src/Tools.tsx`. Do not add
optional-tool failures to overall proxy health. Installation and update actions must prepare a reviewable
plan and pass through `approveToolAction` and the main process's serialized confirmation path.

Tests must inject `ToolDependencies` and use temporary `root`/`home` paths. Never run real client installers,
network fetches, systemd actions or writes to user config in unit tests. Native CLI compatibility is checked
from actual command help and schemas: notably Codex refreshes a marketplace with `plugin marketplace upgrade`
and installs/reinstalls with `plugin add`; it has no `plugin update` subcommand in the inspected runtime.

### End-to-end without systemd

A container without a systemd user session can still drive the whole app:

1. Put a fake `systemctl` first in `PATH` that reads `ExecStart=` from `~/.config/systemd/user/<unit>`, un-escapes
   `$$`/`%%`, and runs it in the background with a pid file (`start`, `stop`, `restart`, `is-active`,
   `show -p MainPID`), plus a `journalctl` that prints its log.
2. Start Electron with Playwright (`_electron.launch`) under `xvfb-run`, with `HOME` and `XDG_CONFIG_HOME` pointing
   at a scratch directory, and replace `dialog.showMessageBox` with a stub that confirms.
3. Click through: Install mitmproxy → Install headroom → switch Claude Code on → `curl` through the proxy →
   Stop/Start → change the port in Settings, and assert on the scratch `settings.json`.

Kill leftover `mitmdump`/`headroom` processes between runs; a stale one on the port makes the next run fail.

The server build needs neither of these: it supervises the services itself. `make image`, then
`docker run -e ADP_WEB_PASSWORD=… -p 127.0.0.1:8080:8080 ghcr.io/redacid/ai-desktop-proxy:dev` and drive it in a
browser, or with `curl` against `/login` and `/rpc/<channel>` (JSON array of arguments). For Kubernetes, load the
image into kind (`kind load docker-image`), install the chart with `image.pullPolicy=Never`, and reach the ingresses
through a port-forward to the controller with the right `Host` header. kind copies `HTTPS_PROXY` from the shell into
its node: create the cluster with the proxy variables unset when they point at this app's proxy on 127.0.0.1.

### The chart in minikube

`make minikube-check` runs the whole loop against a local minikube (`MINIKUBE_PROFILE`, default `minikube`):

| Target | What |
|---|---|
| `minikube-start` | Starts the profile unless it runs, with the shell's proxy variables unset (minikube copies them into its node) |
| `minikube-image` | `make image`, tags it `dev-<image id>` and `minikube image load`s it; the reference goes to `.minikube-image` |
| `minikube-deploy` | `chart-lint`, then `helm upgrade --install` into `MINIKUBE_NAMESPACE` (default `ai-dev`) as `MINIKUBE_RELEASE` (default `adp`) with `image.pullPolicy=Never`, a 1Gi volume, `--wait` |
| `minikube-test` | `scripts/minikube-smoke.sh`: port-forwards both Services and checks `/healthz`, the redirect to `/login`, `421` for a foreign `Host` on the interface and the API, a wrong and a right password (from the chart's Secret), and `401` from the API without a key |
| `minikube-forward` | Prints the password and forwards the interface to 127.0.0.1:8080 and the API to 127.0.0.1:8879 |
| `minikube-logs`, `minikube-clean` | Follow the pod's logs; uninstall and delete the namespace, with the volume the chart keeps |

The content tag makes every rebuilt image a new pod spec, so an upgrade always rolls the pod. Pass extra chart
values with `HELM_ARGS`, e.g. `make minikube-deploy HELM_ARGS='--set web.auth.password=a-long-password'`.

## Adding a client (Cursor, …)

1. Implement `ClientAdapter` in `src/main/clients/<name>.ts`: `configPath`, `watchPaths()`, `inspect(env,
   record)`, `apply(env, previous)` returning an `AppliedRecord`, `remove(record, env)`. Follow the invariants in
   [architecture.md](architecture.md#invariants); reuse `fsutil.ts` for writes.
   A client that honours `HTTPS_PROXY` and a CA file follows `claude-code.ts`; one that only takes a base URL
   follows `codex.ts` and needs a listener in `mitmdumpArgs` plus a route in `cdp_addon.py`'s `plan()`,
   and the same in the built-in proxy (`proxy/server.ts`, `proxy/route.ts`).
2. Register it in `index.ts` (`new ClientManager([new ClaudeCodeAdapter(), new CodexAdapter(), new YourAdapter()], store)`). The UI
   and tray list clients from status, so no UI change is needed.
3. Add tests mirroring `claude-code.test.ts` or `codex.test.ts`.
4. Document it in the user guide (clients table, files the app touches) and the README status.

## Adding a compressor

Today headroom is wired directly (`HeadroomBackend`, `HeadroomService`). A second compressor means extracting a
`CompressorBackend` interface (`health`, `stats`, `info`, `install`, `setup`, …) from those two, choosing the
active one in settings, and passing its URL to the addon as `cdp_upstream`.

## Changing the local API

The API (`src/main/subscriptions/`) is described in three places, and a change to one is a change to all of them in
the same commit:

1. **The server.** Routes in `ApiServer.handle` (`server.ts`); request parsing and answer writing per format in
   `server.ts` (chat completions), `anthropic.ts` (`/v1/messages`) and `responses.ts` (`/v1/responses`).
   `anthropic-upstream.ts` forwards native Messages and token-count requests. Its tests stub the upstream HTTPS request.
2. **The OpenAPI spec** in `openapi.ts`: every path, its request and response schemas, its security scheme and
   its tag. Swagger UI at `/docs` and the `openapi.json` that people import into Postman or generate clients from
   are built from it, so an endpoint missing there does not exist for them. `server.test.ts` checks the list of
   paths: add the new one there.
3. **The user guide** `docs/api.md`: what the endpoint is for, how to call it, its limits and errors.

Before committing, open `/docs` of a running build (or read `openapi.json`) and check the new endpoint is listed.
0.2.16 shipped `/v1/messages` and `/v1/responses` without step 2, so Swagger UI did not show them.

## Review reports

Save each completed review as a Markdown file in the repository's [reports/](../reports/) directory.
Use `<version>-<YYYY-MM-DD>-<review-type>.md` with the version reviewed, the date of the review, and its type,
for example [0.2.23-2026-12-16-bugbot.md](../reports/0.2.23-2026-12-16-bugbot.md).

## Conventions

- TypeScript strict, no unused locals; no shell strings: run commands with argument arrays (`proxy/exec.ts`).
- Comments explain why, not what.
- Every user-visible behaviour change updates the user docs in `docs/` (and `docs-dev/` when internals change) and the README status in the same commit.

## Icons

All icons come from one generator, `scripts/icons.mjs`; edit it and run `make icons`, never the PNGs by hand.
The output is committed, so building the app needs no browser. The generator renders with Playwright's Chromium,
which it resolves from the project or from the global npm root (`npm i -g playwright && npx playwright install chromium`).

The mark is `>•<`: two chevrons squeezing a dot, for traffic pinched through a local proxy and made smaller. The tray
uses it flat in the health colour (same values as `--ok`, `--degraded`, `--down`, `--unknown` in `styles.css`);
the app icon puts it on a dark rounded tile. The animated variant closes the chevrons in and shrinks the dot over
1.2 s: `icon-src/*-animated.svg` animate with SMIL, and the tray plays the same motion from eight `tray/busy-N.png`
frames (blue) while a service action runs. Below 48 px the app icon drops its sheen and draws the mark larger.

## GitHub CI and releases

`.github/workflows/ci.yml` runs on every push (branches and tags) and pull request: Node.js 22, Python 3.13,
`npm ci`, Electron binary installation, `make check`, and `make build` on Ubuntu 24.04.

Pushing a tag exactly matching `MAJOR.MINOR.PATCH`, without a `v` prefix or prerelease suffix (for example
`0.1.0`), also builds Linux x64 deb and rpm packages after validation succeeds. The tag supplies the packaged
app version via electron-builder's `extraMetadata.version`; it does not change the committed package.json.
The job checks each package's version, creates a draft GitHub Release, uploads both packages, then publishes it
with the version’s changelog section (or a generated commit list when no section exists). A failed upload leaves a draft and can be retried by re-running the job.
Published releases are not overwritten. The release job uses the automatic `GITHUB_TOKEN` with `contents: write`;
no personal token is needed. Repository policy must allow that permission.

To release a committed revision, push it and its version tag:

```bash
git tag 0.1.0
git push origin 0.1.0
```

The same tag also runs `.github/workflows/container.yml`: it pushes the image to `ghcr.io/redacid/ai-desktop-proxy`
(`<version>` and `latest`) and the chart, packaged with the tag as its version and appVersion, to
`oci://ghcr.io/redacid/charts/ai-desktop-proxy`. It uses `GITHUB_TOKEN` with `packages: write`; on other pushes and
pull requests it only lints the chart and builds the image. The first push creates both packages as private on
GHCR: make them public once in the package settings. The chart is an OCI artifact rather than a chart repository on
GitHub Pages because Pages already serves the documentation site, and OCI needs no index file or extra branch.
The `version` in `Chart.yaml` is only a placeholder for local use; releases set it from the tag.

Other tag formats still run checks but do not publish a release. Release packages are not code-signed.
`npm run dist -- --rpm --x64 --publish never` can also build an rpm locally; Linux rpm tooling is required.

## Preparing a version

`make bump` increments the patch version in package.json and both app version entries in package-lock.json.
Dependency versions and historical version examples are preserved. Use `make bump BUMP=minor`, `BUMP=major`,
or `make bump VERSION=0.2.0` to choose the next version explicitly. Versions must be plain `MAJOR.MINOR.PATCH`
and greater than the current version. Mismatched manifest/lock versions fail before anything is written.

`make version` performs the same bump and prepends a dated section to `CHANGELOG.md`, listing commit subjects
and short hashes since the highest earlier version tag reachable from HEAD. With no earlier version tag it
lists the full history. The same `BUMP` and `VERSION` arguments apply. Run either `bump` or `version` for a
release; running them one after the other bumps twice. Neither command creates a commit or tag.

For example:

```bash
make version VERSION=0.2.0
# Review CHANGELOG.md and the manifest changes, then commit them.
git add package.json package-lock.json CHANGELOG.md
git commit -m "Prepare release 0.2.0"
git tag 0.2.0
git push origin HEAD
git push origin 0.2.0
```

CI checks out full Git history and uses the matching CHANGELOG.md section as the GitHub Release description.
If a tag has no changelog section, the description is generated directly from the same Git commit range.
The version/changelog helper tests use temporary repositories and run as part of `make check` (`test-release`).

## Self-update delivery

`src/main/updates.ts` wraps electron-updater with a durable two-hour check cadence, manual installation and typed
IPC. The renderer subscribes to state/progress; it never receives an installer path or executes commands. Backend
and clock are injected in unit tests; tests never download or install an update. Preferences/last check live in
`userData/updates.json`. Only packaged deb/rpm (electron-builder's `resources/package-type`) and AppImage builds
are eligible. `autoInstallOnAppQuit`, prereleases and downgrades are disabled.

`electron-builder.yml` uses the public GitHub repository `redacid/ai-desktop-proxy` as the update provider with
plain version tags. Along with deb/rpm, the release workflow must upload the generated `latest-linux.yml`, whose
file entries include package checksums. The package embeds `app-update.yml` and its package type so electron-updater
selects the matching installer. Metadata and both packages are uploaded before the draft release is published.
An end-to-end update test requires two packaged versions published to the configured release feed; unit tests
and a development build cannot validate administrator authentication or distribution-specific installation.

## Bootstrap installer

The root `install.sh` is a standalone Bash script served only from the `main` branch after changes have been merged.
It supports `curl | bash` without a checkout or npm build. It only runs package-manager commands as root; uv,
mitmproxy and headroom belong to the invoking desktop user. The release workflow uploads `SHA256SUMS` alongside
the packages and update metadata. The installer validates release names, URLs, package identity/version and SHA-256
before passing the package to apt-get/dnf/zypper. Node's fallback distribution is checked against nodejs.org's
SHASUMS256.txt; uv uses Astral's official installer. Tests replace commands in a temporary PATH and HOME; they
never run real sudo/package managers or network calls. `make test-install` is included in `make check`.

## Documentation site and screenshots

Documentation has two audiences and two directories:

- `docs/` is for people who use the app: installing, the interface, tools, settings, troubleshooting. It builds into
  the MkDocs site on GitHub Pages and is also readable as GitHub Markdown. Keep it free of build commands, module
  names and internals; link to the repository for those.
- `docs-dev/` is for contributors: architecture and invariants, development, roadmap. It is plain Markdown in the
  repository and is not published.

`mkdocs.yml` provides navigation; `docs/index.md` is the homepage and `docs/interface.md` is the illustrated tab
tour. Screenshots are committed in `docs/images/`, so a site build requires no running app or browser.

Keep each English `docs/name.md` paired with `docs/name.uk.md`. Link to the matching language in Markdown and reuse `docs/images/`. Add new titles to `nav` and `nav_translations` in `mkdocs.yml`. The i18n plugin keeps English URLs unchanged and publishes Ukrainian under `/uk/`. Check the language link in `docs-theme/main.html` in both directions on a nested page.

The Ukrainian theme uses Babel for interface strings and `docs/search-uk.js` for substring search over Ukrainian sections in the shared MkDocs index. Test a Cyrillic query such as `встановлення` when upgrading MkDocs.

### Build and preview

```bash
python3 -m venv .venv-docs
.venv-docs/bin/python -m pip install -r docs/requirements.txt
make docs-build
make docs-serve
```

Open `http://127.0.0.1:8000/`. The build uses strict mode: missing pages, links and images must be fixed. Generated
`site/` and `.venv-docs/` are ignored. The Python environment is documentation-only, separate from the desktop app.

### Refresh screenshots after a UI change

```bash
npm install --global playwright
playwright install chromium
make docs-screenshots
```

The screenshot script reuses Playwright's local/global installation like `scripts/icons.mjs`; a custom installation
can be passed with `PLAYWRIGHT_MODULE=/absolute/path/to/playwright`. It loads the production renderer, supplies
`scripts/docs-fixture.mjs` through a read-only mock API and captures Overview, Savings, Tools, API, Requests and Settings at a fixed
viewport, locale and timezone. It checks for renderer errors and horizontal overflow. No real home files, provider
requests or systemd services are accessed. Screenshots show sample figures and tool versions, not current releases.
Commit the regenerated PNG files with any relevant tour updates.

### Publish on release

The existing CI workflow builds the site on each push/pull request and uploads a Pages artifact. A separate Pages
job waits for **both** the docs build and the deb/rpm release job to succeed on a version tag. It deploys the artifact
from that same workflow run, so documentation matches the released revision. Branch/PR builds never deploy.
This does not rely on a `release: published` event: releases created using `GITHUB_TOKEN` do not start another workflow.

One-time repository setup after merging:

1. In **Settings → Pages → Build and deployment**, select **GitHub Actions** as the source.
2. If the `github-pages` environment has deployment restrictions, allow release tags (for example `*.*.*`).
3. Push the next version tag as described above. The site is published at
   `https://redacid.github.io/ai-desktop-proxy/`. The workflow needs `pages: write` and `id-token: write` only in
   the deployment job; it does not create or force-push a `gh-pages` branch.

The site serves the latest deployed release, without a separate archive per version. Git tags retain older Markdown
and screenshots. To make documentation available before the next release, build/preview it locally.
