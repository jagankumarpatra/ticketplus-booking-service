#!/usr/bin/env bash
set -euo pipefail

curl() {
  case "$*" in
    *deploy-hook.example*)
      if [[ "$TEST_CASE" == queued ]]; then echo '{}'; else echo '{"deploy":{"id":"dep-1"}}'; fi ;;
    *api.render.com*)
      case "$TEST_CASE" in
        failed) echo '{"status":"build_failed"}' ;;
        mismatch) echo '{"status":"live","commit":{"id":"different"}}' ;;
        *) echo '{"status":"live","commit":{"id":"verified-commit"}}' ;;
      esac ;;
    *health.example*)
      if [[ "$TEST_CASE" == unhealthy ]]; then echo '{"ok":false}'; else echo '{"ok":true}'; fi ;;
    *) echo 'Unexpected URL' >&2; return 1 ;;
  esac
}
sleep() { :; }
export -f curl sleep
export RENDER_DEPLOY_HOOK_URL="https://deploy-hook.example"
export RENDER_API_KEY="test"
export RENDER_SERVICE_ID="service-test"
export SERVICE_HEALTH_URL="https://health.example/health"
export GITHUB_SHA="verified-commit"

export TEST_CASE=success
bash .github/scripts/deploy-render.sh >/dev/null
for TEST_CASE in queued failed mismatch unhealthy; do
  export TEST_CASE
  if bash .github/scripts/deploy-render.sh >/dev/null 2>&1; then
    echo "Deploy script incorrectly passed the ${TEST_CASE} scenario." >&2
    exit 1
  fi
done
echo "Render deploy verification scenarios passed."
