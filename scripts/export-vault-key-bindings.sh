#!/usr/bin/env bash
# D-P1-3. Operator-only remote read. See docs/runbooks/vault-key-durability.md.
# VAULT_D1_ENV=<declared estate> bash scripts/export-vault-key-bindings.sh [OUT_DIR]
# Never use shell tracing. The inventory contains private authorization metadata.
set -euo pipefail
umask 077

[[ $# -le 1 ]] || { echo 'Expected at most one private output directory.' >&2; exit 2; }
estate="${VAULT_D1_ENV:-}"
[[ "$estate" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] || { echo 'Set VAULT_D1_ENV to the reviewed estate.' >&2; exit 2; }
scripts="$(cd -- "$(dirname -- "$0")" && pwd -P)"
vault="$scripts/../apps/vault"
# Do not let an unconfigured alias fall back to a different database.
if ! awk -v section="[[env.$estate.d1_databases]]" '
  /^\[/ { selected = ($0 == section) }
  selected && /^binding[[:space:]]*=[[:space:]]*"DB"([[:space:]]*#.*)?[[:space:]]*$/ { found = 1 }
  END { exit !found }
' "$vault/wrangler.toml"; then
  echo 'Expected a declared estate with a DB binding.' >&2
  exit 2
fi
out="${1:-$HOME/.local/share/ap-home/vault-key-bindings}"
mkdir -p -- "$out"
out="$(cd -- "$out" && pwd -P)"
verify="$scripts/verify-vault-key-bindings.mjs"
query="$(node "$verify" --query "$estate" "$out")"
base="vault_key_bindings-${estate}-$(date -u +%Y%m%dT%H%M%SZ).json"
tmp="$(mktemp -d "$out/.inventory-XXXXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 1' HUP INT TERM

# One read-only statement covers the map, withdrawals and spent proofs together.
# Keep partial output and provider diagnostics private even on failure.
if ! ( cd "$vault" && pnpm exec wrangler d1 execute DB --env "$estate" --remote --json --command "$query" ) \
  >"$tmp/$base" 2>"$tmp/diagnostics"; then
  echo 'Inventory query failed. No snapshot published.' >&2
  exit 1
fi
node "$verify" "$tmp/$base" "$estate" --record-checksum
# Do not replace an earlier snapshot. Link the data last so a visible JSON
# file always has a completed checksum next to it. Both files are mode 0600.
[[ ! -e "$out/$base" && ! -e "$out/$base.sha256" ]] || { echo 'Snapshot name collision.' >&2; exit 1; }
ln "$tmp/$base.sha256" "$out/$base.sha256"
ln "$tmp/$base" "$out/$base"
echo "Inventory written to $base and $base.sha256. Retain them in independent protected storage."
