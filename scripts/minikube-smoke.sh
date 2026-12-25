#!/usr/bin/env bash
# Smoke test of the chart deployed by `make minikube-deploy`: port-forwards both Services and checks that the web
# interface and the API answer, refuse unknown Host names and sign in with the release's password.
# Usage: scripts/minikube-smoke.sh <kube-context> <namespace> <release>
set -euo pipefail

ctx=$1 ns=$2 release=$3
k() { kubectl --context "$ctx" -n "$ns" "$@"; }

fullname=$(k get deploy -l "app.kubernetes.io/instance=$release" -o jsonpath='{.items[0].metadata.name}')
[ -n "$fullname" ] || { echo "no deployment for release $release in $ns" >&2; exit 1; }
web_port=18080 api_port=18879

tmp=$(mktemp -d)
pids=()
cleanup() { [ ${#pids[@]} -eq 0 ] || kill "${pids[@]}" 2>/dev/null || true; rm -rf "$tmp"; }
trap cleanup EXIT

# Not through k(): the background job would be a subshell, and killing it would leave kubectl running.
kubectl --context "$ctx" -n "$ns" port-forward "svc/$fullname-web" "$web_port:$(k get svc "$fullname-web" -o jsonpath='{.spec.ports[0].port}')" >"$tmp/pf-web.log" 2>&1 &
pids+=($!)
kubectl --context "$ctx" -n "$ns" port-forward "svc/$fullname-api" "$api_port:$(k get svc "$fullname-api" -o jsonpath='{.spec.ports[0].port}')" >"$tmp/pf-api.log" 2>&1 &
pids+=($!)

# Wait for both forwards (and the API, which starts after the web interface) to answer at all.
for _ in $(seq 100); do
  curl -fsS -o /dev/null "http://127.0.0.1:$web_port/healthz" 2>/dev/null \
    && [ "$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$api_port/v1/models" 2>/dev/null || true)" != 000 ] && break
  sleep 0.3
done

fail=0
check() { # name, expected status, curl arguments...
  local name=$1 want=$2; shift 2
  local got
  got=$(curl -sS -o "$tmp/body" -w '%{http_code}' "$@" || echo 000)
  if [ "$got" = "$want" ]; then echo "ok   $name ($got)"; else echo "FAIL $name: want $want, got $got" >&2; head -c 300 "$tmp/body" >&2; echo >&2; fail=1; fi
}

web=http://127.0.0.1:$web_port
check 'web /healthz' 200 "$web/healthz"
check 'web / redirects to /login' 303 "$web/"
check 'web refuses an unknown Host' 421 -H 'Host: evil.example' "$web/"

secret=$(k get secret -l "app.kubernetes.io/instance=$release" -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [ -n "$secret" ]; then
  password=$(k get secret "$secret" -o jsonpath='{.data.password}' | base64 -d)
  check 'web wrong password' 401 -H "Origin: $web" --data-urlencode 'password=wrong' "$web/login"
  check 'web sign-in' 303 -c "$tmp/cookies" -H "Origin: $web" --data-urlencode "password=$password" "$web/login"
  check 'web / after sign-in' 200 -b "$tmp/cookies" "$web/"
else
  echo "skip sign-in checks: no Secret from the chart (web.auth off or existingSecret)"
fi

# The API accepts 127.0.0.1 only on its own port, so the forwarded requests carry the in-pod Host.
api=http://127.0.0.1:$api_port
check 'api without a key' 401 -H 'Host: 127.0.0.1:8879' "$api/v1/models"
check 'api refuses an unknown Host' 421 -H 'Host: evil.example' "$api/v1/models"
check 'api by its Service name' 401 -H "Host: $fullname-api.$ns.svc:8879" "$api/v1/models"

exit $fail
