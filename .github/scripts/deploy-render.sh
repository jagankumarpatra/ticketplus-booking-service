#!/usr/bin/env bash
set -euo pipefail

: "${RENDER_DEPLOY_HOOK_URL:?Missing RENDER_DEPLOY_HOOK_URL}"
: "${RENDER_API_KEY:?Missing RENDER_API_KEY}"
: "${RENDER_SERVICE_ID:?Missing RENDER_SERVICE_ID}"
: "${SERVICE_HEALTH_URL:?Missing SERVICE_HEALTH_URL}"
: "${GITHUB_SHA:?Missing GITHUB_SHA}"

# Render can return 202 without a deploy ID when an overlapping deploy is queued.
# Fail instead of claiming that a health check proved this commit was deployed.
response="$(curl --silent --show-error --fail-with-body --request POST --get --data-urlencode "ref=${GITHUB_SHA}" "$RENDER_DEPLOY_HOOK_URL")"
deploy_id="$(jq -er '.deploy.id | select(type == "string" and length > 0)' <<<"$response")" || {
  echo "Render did not return a deploy ID; check for an overlapping deploy." >&2
  exit 1
}
echo "Waiting for Render deploy ${deploy_id}"
status=""
for attempt in {1..60}; do
  deploy="$(curl --silent --show-error --fail --header "Authorization: Bearer ${RENDER_API_KEY}" "https://api.render.com/v1/services/${RENDER_SERVICE_ID}/deploys/${deploy_id}")"
  status="$(jq -er '.status' <<<"$deploy")"
  case "$status" in
    live)
      actual_sha="$(jq -er '.commit.id' <<<"$deploy")"
      if [[ "$actual_sha" != "$GITHUB_SHA" ]]; then
        echo "Render deployed a different commit; refusing to pass the smoke check." >&2
        exit 1
      fi
      break
      ;;
    build_failed|update_failed|pre_deploy_failed|canceled|deactivated)
      echo "Render deployment failed: ${status}" >&2
      exit 1
      ;;
  esac
  sleep 15
done
if [[ "$status" != "live" ]]; then echo "Render deployment did not become live in time." >&2; exit 1; fi

for attempt in {1..20}; do
  if curl --silent --show-error --fail --max-time 12 "$SERVICE_HEALTH_URL" | jq -e '.ok == true' >/dev/null; then
    echo "Deployment is live and the health check passed."
    exit 0
  fi
  sleep 15
done
echo "The deployment is live, but its health check did not pass." >&2
exit 1
