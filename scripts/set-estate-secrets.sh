#!/usr/bin/env bash
# Put an estate's secrets on its four Workers. Values come from `.estate-<name>.local` (0600, gitignored,
# written by scripts/bootstrap-estate.mts); none is ever printed, and an unset one is SKIPPED with the
# consequence named — a Worker deployed without it fails closed on the path that needs it, which is the
# honest outcome, not a quiet degradation.
#
# Each secret goes only to the Workers that must agree on it:
#   A2A_MAC_SECRET            runtime + vault   (the service MAC on the A2A→MCP hop)
#   GATEWAY_ASSERTION_SECRET  runtime + vault + edge
#   A2A_CUSTODY_BRIDGE_SECRET runtime           (the Home holds the other half, as a Vercel env var)
#
# Usage: scripts/set-estate-secrets.sh <estate>        e.g. scripts/set-estate-secrets.sh impact-agent
set -euo pipefail
cd "$(dirname "$0")/.."
EST="${1:?usage: set-estate-secrets.sh <estate>}"
F=".estate-${EST}.local"
[ -f "$F" ] || { echo "no $F — run: npx tsx scripts/bootstrap-estate.mts --estate $EST"; exit 1; }
set -a; . "./$F"; set +a
# Cloudflare estates keep the same allowlists below. Queue only the names,
# serialize values on stdin once per Worker and never put values in argv.
mode="${2:-}"
keys=()
flush() {
  if [ "${#keys[@]}" -eq 0 ]; then return 0; fi
  # The first Worker's command runs alone (it renews an expired Cloudflare sign-in; commands started together would each
  # try to); the others run beside each other and are waited for at the end.
  local cfg="$1" n="${#keys[@]}" data
  # ESTATE_MORE_SECRETS_<VAULT|RUNTIME|EDGE|HOME_MCP>: more of that Worker's secrets as JSON, from the builder, so each
  # Worker gets one command (a second one for the same Worker was eight seconds on a new estate).
  local tag; case "$cfg" in */vault/*) tag=VAULT ;; */agent-runtime/*) tag=RUNTIME ;; */edge/*) tag=EDGE ;; *) tag=HOME_MCP ;; esac
  data="$(MORE_NAME="ESTATE_MORE_SECRETS_$tag" node -e 'const data = Object.fromEntries(process.argv.slice(1).map(k=>[k,process.env[k]])); Object.assign(data, JSON.parse(process.env[process.env.MORE_NAME] || "{}")); process.stdout.write(JSON.stringify(data))' "${keys[@]}")"
  keys=()
  one() { printf '%s' "$data" | pnpm exec wrangler secret bulk --env "$EST" -c "$cfg" >/dev/null 2>&1 && echo "  installed $n settings for $cfg" || { echo "Could not install secrets for $cfg" >&2; return 1; }; }
  # ESTATE_SECRETS_TOGETHER=1: the builder has seen that the sign-in will not be renewed in the next minutes.
  if [ -z "${first_done:-}" ] && [ "${ESTATE_SECRETS_TOGETHER:-}" != 1 ]; then first_done=1; one; else one & pids+=("$!"); fi
}
pids=()
put() { local cfg="$1" name="$2" why="$3"; local val="${!name:-}"
  if [ -z "$val" ]; then echo "  skip  $name — $why"; return; fi
  if [ "$mode" = '--bulk' ]; then
    case "$name" in
      A2A_MASTER_PRIVATE_KEY|A2A_INTERACTIONS_SESSION_PRIVATE_KEY) echo "Refusing local signing key $name" >&2; return 1 ;;
    esac
    keys+=("$name")
    return 0
  fi
  printf '%s' "$val" | pnpm exec wrangler secret put "$name" --env "$EST" -c "$cfg" >/dev/null && echo "  set   $name"; }

echo "imb-vault (apps/vault) — the record:"
for n in RPC_URL A2A_MAC_SECRET GATEWAY_ASSERTION_SECRET OAUTH_SIGNING_SECRET DEMO_VAULT_LOCAL_KEK_SECRET; do
  put apps/vault/wrangler.toml "$n" "every vault read refuses"; done
flush apps/vault/wrangler.toml

echo "imb-runtime (apps/agent-runtime) — the agent:"
for n in RPC_URL SESSION_JWT_SECRETS CSRF_SECRET A2A_SESSION_SECRET A2A_MASTER_PRIVATE_KEY A2A_INTERACTIONS_SESSION_PRIVATE_KEY A2A_CUSTODY_ROOT_KEY A2A_MAC_SECRET A2A_CUSTODY_BRIDGE_SECRET GATEWAY_ASSERTION_SECRET GEMINI_API_KEY; do
  put apps/agent-runtime/wrangler.toml "$n" "the path that needs it fails closed"; done
flush apps/agent-runtime/wrangler.toml

echo "imb-edge (apps/edge) — admission:"
for n in RPC_URL GATEWAY_ASSERTION_SECRET; do put apps/edge/wrangler.toml "$n" "admission refuses"; done
flush apps/edge/wrangler.toml

echo "imb-home-mcp (apps/home-mcp) — Claude's entrance:"
for n in HOME_MCP_PRIVATE_KEY HOME_MCP_ACT_KEY TOKEN_SECRET; do put apps/home-mcp/wrangler.toml "$n" "no client can connect"; done
flush apps/home-mcp/wrangler.toml
failed=0; for p in "${pids[@]}"; do wait "$p" || failed=1; done; [ "$failed" = 0 ] || exit 1

echo "done — the Home's half (A2A_CUSTODY_BRIDGE_SECRET, DEMO_SIGNER_SECRET, the broker JWK) is installed separately on the Home."
