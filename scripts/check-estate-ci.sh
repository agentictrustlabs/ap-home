#!/usr/bin/env bash
# Check one repository and revision. Never print a credential or provider response.
set -euo pipefail
fail() { echo "$1" >&2; exit 1; }
mode=${1:-}
attempts=120
case "$mode" in
  --town)
    repo=${AP_TOWN_REPO:?}
    commit=$(git -C ap-town rev-parse HEAD)
    [[ -z "$(git -C ap-town status --porcelain)" ]] || fail 'Town must have a clean checkout.'
    ;;
  --production)
    commit=$(git rev-parse HEAD)
    [[ -z "${AP_DEPLOY_OVERRIDE:-}" && -z "$(git status --porcelain)" && "$commit" == "$(git rev-parse origin/master)" ]] ||
      fail 'Production requires a clean checkout of origin/master without a deploy override.'
    repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
    ;;
  --local-source)
    # A local Vercel redeploy builds from the named GitHub repository, never the local working tree.
    repo=${2:?}
    attempts=1
    ;;
  ''|--confirm)
    [[ "${GITHUB_REF:-}" == refs/heads/master ]] || fail 'Estate deployment requires master.'
    repo=${GITHUB_REPOSITORY:?}
    commit=${GITHUB_SHA:?}
    if [[ "$mode" == --confirm ]]; then
      attempts=1
      # A resumed one-click run already checked its generated-file diff against this commit.
      git merge-base --is-ancestor "$commit" HEAD || fail 'Home base revision changed.'
    else
      [[ "$commit" == "$(git rev-parse HEAD)" ]] || fail 'Estate deployment requires the selected master commit.'
    fi
    ;;
  *) fail 'Unknown estate CI mode.' ;;
esac

[[ "$repo" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*/[a-zA-Z0-9_.-]+$ ]] || fail 'Expected a GitHub owner and repository.'
current_master() { gh api "repos/$repo/git/ref/heads/master" --jq .object.sha; }
if [[ "$mode" == --local-source ]]; then commit=$(current_master); fi
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || fail 'Expected a complete Git revision.'

# Push CI and deploy can start together. Confirm the branch again after the wait.
for ((attempt=1; attempt<=attempts; attempt++)); do
  state=$(gh run list --repo "$repo" --workflow ci.yml --event push --branch master \
    --commit "$commit" --limit 1 --json status,conclusion \
    --jq 'if .[0].status == "completed" then .[0].conclusion else "pending" end')
  case "$state" in
    success)
      [[ "$commit" == "$(current_master)" ]] || fail 'Master changed. Start again from the new revision.'
      if [[ "$mode" == --local-source ]]; then printf '%s\n' "$commit"; fi
      exit 0 ;;
    pending) if (( attempt < attempts )); then sleep 10; fi ;;
    *) fail 'Estate deployment requires successful CI on this master commit.' ;;
  esac
done
fail 'No successful CI result for this master commit.'
