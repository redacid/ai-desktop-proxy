# Server build of AI Desktop Proxy for containers and Kubernetes: the app without Electron (plain Node),
# its web interface on :8080 and the local OpenAI-compatible API on :8879. See docs/kubernetes.md.

ARG NODE_IMAGE=node:22-bookworm-slim
ARG UV_IMAGE=ghcr.io/astral-sh/uv:latest

FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
# The Electron binary is not needed to build, only its package metadata.
RUN ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --ignore-scripts --no-audit --no-fund
COPY electron.vite.config.ts tsconfig.json tsconfig.node.json tsconfig.web.json ./
COPY src ./src
COPY resources ./resources
RUN npx electron-vite build

FROM ${UV_IMAGE} AS uv

FROM ${NODE_IMAGE}
ARG VERSION=""
# The subscription CLIs the API runs; "latest" unless pinned at build time.
ARG CLAUDE_CODE_VERSION=latest
ARG CODEX_VERSION=latest
ARG GEMINI_CLI_VERSION=latest
# Reads the agents' vault (src/main/subscriptions/vault.ts); keep in step with BW_PACKAGE in vault-manager.ts.
ARG BITWARDEN_CLI_VERSION=2026.11.2
# python3: Gemini CLI's login runs in a pseudo-terminal through Python's pty; iproute2: `ss` tells which process
# holds a port; openssh-client: ssh-keygen for keys agents add to the vault; tini: forwards signals and reaps the CLIs' children.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates python3 iproute2 openssh-client tini \
 && rm -rf /var/lib/apt/lists/* \
 && npm install --global --no-audit --no-fund \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" "@google/gemini-cli@${GEMINI_CLI_VERSION}" \
 && npm install --global --ignore-scripts --no-audit --no-fund "@bitwarden/cli@${BITWARDEN_CLI_VERSION}" \
 && npm cache clean --force \
 && useradd --uid 10001 --home-dir /data --no-create-home --shell /usr/sbin/nologin adp \
 && mkdir -p /data && chown adp:adp /data
COPY --from=uv /uv /uvx /usr/local/bin/
WORKDIR /app
COPY --from=build /src/out ./out
COPY --from=build /src/resources/mitmproxy ./resources/mitmproxy
COPY package.json ./

# Everything the app keeps lives under HOME, which is the volume: settings, the subscriptions' logins,
# unit files, mitmproxy's CA and whatever is installed from the interface (uv tools, Python, npm packages).
# Claude Code and Codex started in the container by hand use the logins made on the API tab.
ENV HOME=/data \
    CLAUDE_CONFIG_DIR=/data/.config/ai-desktop-proxy/subscriptions/claude \
    CODEX_HOME=/data/.config/ai-desktop-proxy/subscriptions/codex \
    PATH=/data/.local/bin:$PATH \
    ADP_VERSION=${VERSION} \
    ADP_WEB_HOST=0.0.0.0 \
    ADP_WEB_PORT=8080 \
    ADP_API_HOST=0.0.0.0 \
    NODE_ENV=production \
    PYTHONUNBUFFERED=1 \
    DISABLE_AUTOUPDATER=1
USER 10001:10001
VOLUME /data
EXPOSE 8080 8879
ENTRYPOINT ["/usr/bin/tini", "--", "node", "/app/out/main/headless.js"]
