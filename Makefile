# Build and run targets for the Electron app. `make` alone lists them.
NPM      ?= npm
NODE_BIN := node_modules/.bin
STAMP    := node_modules/.install-stamp
# Written by electron's postinstall once its binary is downloaded.
ELECTRON := node_modules/electron/path.txt

.DEFAULT_GOAL := help
IMAGE    ?= ghcr.io/redacid/ai-desktop-proxy:dev

.PHONY: help
help: ## Show this list
	@grep -hE '^[a-zA-Z_-]+:.*## ' $(MAKEFILE_LIST) | awk 'BEGIN{FS=":.*## "}{printf "  \033[36m%-18s\033[0m %s\n",$$1,$$2}'

$(STAMP): package.json $(wildcard package-lock.json)
	$(NPM) $(if $(wildcard package-lock.json),ci,install)
	@touch $@

# npm skips electron's postinstall when ignore-scripts is set, leaving no binary
# ("Error: Electron uninstall"). Download it explicitly in that case.
$(ELECTRON): $(STAMP)
	node node_modules/electron/install.js

.PHONY: install
install: $(STAMP) $(ELECTRON) ## Install npm dependencies (npm ci when package-lock.json exists)

.PHONY: dev
dev: $(STAMP) $(ELECTRON) ## Run in dev mode with hot reload
	$(NPM) run dev

.PHONY: build
build: $(STAMP) ## Build main, preload and renderer into out/
	$(NPM) run build

.PHONY: run
run: build $(ELECTRON) ## Build, then start the built app
	$(NODE_BIN)/electron-vite preview

.PHONY: run-hidden
run-hidden: build $(ELECTRON) ## Build, then start straight into the tray
	$(NODE_BIN)/electron-vite preview -- --hidden

.PHONY: typecheck
typecheck: $(STAMP) ## Type-check main, preload and renderer
	$(NPM) run typecheck

.PHONY: test
test: $(STAMP) ## Run unit tests (vitest)
	$(NPM) test

.PHONY: test-addon
test-addon: ## Run the mitmproxy addon tests (python3, no mitmproxy needed)
	python3 resources/mitmproxy/test_cdp_addon.py

.PHONY: test-legacy
test-legacy: ## Run the old settings_env.py test
	cd legacy && python3 test_settings_env.py

.PHONY: lint
lint: typecheck ## Alias for typecheck until a linter is added

.PHONY: check
check: typecheck test test-addon test-release test-install ## Everything CI should run

.PHONY: run-server
run-server: build ## Start the server build (web interface on 127.0.0.1:8080, HOME in .server-home/); needs ADP_WEB_PASSWORD
	HOME=$(CURDIR)/.server-home ADP_WEB_HOST=127.0.0.1 node out/main/headless.js

.PHONY: image
image: ## Build the container image (IMAGE=ghcr.io/redacid/ai-desktop-proxy:dev)
	docker build --build-arg VERSION=$$(node -p 'require("./package.json").version')-dev -t $(IMAGE) .

.PHONY: chart-lint
chart-lint: ## Lint and render the Helm chart (needs helm)
	helm lint --strict charts/ai-desktop-proxy
	helm template t charts/ai-desktop-proxy --set web.ingress.enabled=true --set api.ingress.enabled=true --set vault.enabled=true --set vault.url=https://vault.example.com --set vault.existingSecret=agents-vault > /dev/null

# Development deployment of the chart into minikube. The image is built locally, tagged by its content and loaded
# into the cluster (pullPolicy=Never), so every rebuild rolls the pod and nothing is pulled from GHCR.
MINIKUBE_PROFILE   ?= minikube
MINIKUBE_NAMESPACE ?= ai-dev
MINIKUBE_RELEASE   ?= adp
# Extra arguments for `helm upgrade --install`, e.g. HELM_ARGS='--set web.auth.password=a-long-password'.
HELM_ARGS          ?=
MINIKUBE   := minikube -p $(MINIKUBE_PROFILE)
KUBECTL_MK := kubectl --context $(MINIKUBE_PROFILE) -n $(MINIKUBE_NAMESPACE)
# minikube copies the shell's proxy variables into its node; they may point at this app's proxy on 127.0.0.1.
NO_PROXY_ENV := env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy -u ALL_PROXY -u all_proxy

.PHONY: minikube-start
minikube-start: ## Start the minikube profile unless it runs (MINIKUBE_PROFILE=minikube)
	@$(MINIKUBE) status >/dev/null 2>&1 || $(NO_PROXY_ENV) $(MINIKUBE) start

.PHONY: minikube-image
minikube-image: image minikube-start ## Build the image and load it into minikube under a content tag
	@tag=dev-$$(docker image inspect -f '{{.Id}}' $(IMAGE) | sed 's/^sha256://' | cut -c1-12); \
	 repo=$$(echo '$(IMAGE)' | sed 's/:[^:/]*$$//'); \
	 docker tag $(IMAGE) $$repo:$$tag && \
	 echo "loading $$repo:$$tag into minikube" && \
	 $(MINIKUBE) image load $$repo:$$tag && \
	 echo "$$repo:$$tag" > .minikube-image

.PHONY: minikube-deploy
minikube-deploy: chart-lint minikube-image ## Install or upgrade the chart in minikube from the local image and wait for it
	@ref=$$(cat .minikube-image); \
	 helm upgrade --install $(MINIKUBE_RELEASE) charts/ai-desktop-proxy \
	   --kube-context $(MINIKUBE_PROFILE) --namespace $(MINIKUBE_NAMESPACE) --create-namespace \
	   --set image.repository=$${ref%:*} --set image.tag=$${ref##*:} --set image.pullPolicy=Never \
	   --set persistence.size=1Gi --set resources.limits.memory=2Gi \
	   --wait --timeout 5m $(HELM_ARGS)

.PHONY: minikube-test
minikube-test: ## Smoke-test the release in minikube: health, Host checks, sign-in, API key check
	scripts/minikube-smoke.sh $(MINIKUBE_PROFILE) $(MINIKUBE_NAMESPACE) $(MINIKUBE_RELEASE)

.PHONY: minikube-check
minikube-check: minikube-deploy minikube-test ## Deploy to minikube, then smoke-test it

.PHONY: minikube-forward
minikube-forward: ## Port-forward the web interface to 127.0.0.1:8080 and the API to 127.0.0.1:8879
	@echo "password: $$($(KUBECTL_MK) get secret $(MINIKUBE_RELEASE)-ai-desktop-proxy-web -o jsonpath='{.data.password}' 2>/dev/null | base64 -d)"
	$(KUBECTL_MK) port-forward svc/$(MINIKUBE_RELEASE)-ai-desktop-proxy-web 8080:8080 & \
	 $(KUBECTL_MK) port-forward svc/$(MINIKUBE_RELEASE)-ai-desktop-proxy-api 8879:8879; kill %1

.PHONY: minikube-logs
minikube-logs: ## Follow the pod's logs in minikube
	$(KUBECTL_MK) logs -f deploy/$(MINIKUBE_RELEASE)-ai-desktop-proxy

.PHONY: minikube-clean
minikube-clean: ## Uninstall the release and delete its namespace (with the kept volume) from minikube
	-helm uninstall $(MINIKUBE_RELEASE) --kube-context $(MINIKUBE_PROFILE) --namespace $(MINIKUBE_NAMESPACE) --wait
	kubectl --context $(MINIKUBE_PROFILE) delete namespace $(MINIKUBE_NAMESPACE) --ignore-not-found
	rm -f .minikube-image

.PHONY: dist
dist: build $(ELECTRON) ## Package AppImage and deb into dist/
	$(NODE_BIN)/electron-builder --linux

.PHONY: dist-appimage
dist-appimage: build $(ELECTRON) ## Package only the AppImage
	$(NODE_BIN)/electron-builder --linux AppImage

.PHONY: dist-deb
dist-deb: build $(ELECTRON) ## Package only the deb
	$(NODE_BIN)/electron-builder --linux deb

.PHONY: icons
icons: ## Regenerate app and tray icons from scripts/icons.mjs (needs Playwright's Chromium)
	node scripts/icons.mjs

.PHONY: clean
clean: ## Remove build output (out/, dist/)
	rm -rf out dist

.PHONY: distclean
distclean: clean ## Also remove node_modules
	rm -rf node_modules

# VERSION=1.2.3 for an explicit version; otherwise BUMP=patch|minor|major (default patch).
.PHONY: bump
bump: ## Update the app version in package.json and package-lock.json
	VERSION="$(VERSION)" BUMP="$(or $(BUMP),patch)" python3 scripts/version.py bump

.PHONY: version
version: ## Bump the version and prepend commits since the previous version to CHANGELOG.md
	VERSION="$(VERSION)" BUMP="$(or $(BUMP),patch)" python3 scripts/version.py version

.PHONY: test-release
test-release: ## Test version bumps and changelog generation in temporary Git repositories
	python3 scripts/test_version.py

.PHONY: test-install
test-install: ## Check installer syntax and test package selection without system/network access
	bash -n install.sh
	python3 scripts/test_install.py

DOCS_PYTHON ?= .venv-docs/bin/python

.PHONY: docs-build
docs-build: ## Build the documentation site with strict link validation
	$(DOCS_PYTHON) -m mkdocs build --strict

.PHONY: docs-serve
docs-serve: ## Preview the documentation site locally
	$(DOCS_PYTHON) -m mkdocs serve --dev-addr 127.0.0.1:8000

.PHONY: docs-screenshots
docs-screenshots: build ## Capture every tab with demo data (needs Playwright and Chromium)
	node scripts/docs-screenshots.mjs
