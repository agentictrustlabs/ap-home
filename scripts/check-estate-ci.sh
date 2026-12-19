#!/usr/bin/env bash
# Run in a credentialed estate workflow immediately after checkout and before any cloud action.
set -euo pipefail
commit=$(git rev-parse HEAD)
repo=()
if [[ "${1:-}" == --production ]]; then
  [[ -z "${AP_DEPLOY_OVERRIDE:-}" && -z "$(git status --porcelain)" && "$commit" == "$(git rev-parse origin/master)" ]] || {
    echo 'Production requires a clean checkout of origin/master without a deploy override.' >&2; exit 1;
  }
else
  [[ "${GITHUB_REF:-}" == refs/heads/master && "${GITHUB_SHA:-}" == "$commit" ]] || {
    echo 'Estate deployment requires the selected master commit.' >&2; exit 1;
  }
  repo=(--repo "$GITHUB_REPOSITORY")
fi
# A push starts CI and estate-deploy concurrently. Wait only for that commit's latest master push run.
for attempt in {1..120}; do
  state=$(gh run list "${repo[@]}" --workflow ci.yml --event push --branch master \
    --commit "$commit" --limit 1 --json status,conclusion \
    --jq 'if .[0].status == "completed" then .[0].conclusion else "pending" end')
  case "$state" in
    success) exit 0 ;;
    pending) sleep 10 ;;
    *) echo 'Estate deployment requires successful CI on this master commit.' >&2; exit 1 ;;
  esac
done
echo 'No successful CI result for this master commit.' >&2
exit 1
