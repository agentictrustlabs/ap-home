#!/usr/bin/env bash
# Fast local feedback with each app's own Vitest config. CI runs the full suites.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

suite() {
  local app="$1" file
  shift
  # Vitest's filters silently skip individual missing files.
  for file in "$@"; do
    [[ -f "$app/$file" ]] || { echo "Missing $app/$file" >&2; return 1; }
  done
  pnpm --dir "$app" exec vitest run --maxWorkers=2 "$@"
}

# The real InteractionsDO exercises the mailbox path beyond the direct unit tests.
suite apps/agent-runtime \
  test/interactions-do-library-cache.test.ts \
  test/federated-credentials.test.ts \
  test/federated-confirmation.test.ts \
  test/federated-holder.test.ts \
  test/federated-mailbox.test.ts \
  test/federated-offers.test.ts \
  test/federated-sponsor.test.ts \
  test/federated-trust.test.ts \
  test/federated-trust-worker.test.ts \
  test/audit-cr4-connector-holder.test.ts \
  test/interactions-do-scoped-read.test.ts \
  test/email-holder-proof.test.ts \
  test/interactions-do-gate.test.ts &
runtime=$!

result=0
suite apps/home \
  server/_lib/email-sender.test.ts \
  server/connect/account-badge-signin.test.ts \
  server/connect/credential-binding.test.ts \
  server/connect/library.test.ts \
  server/connect/signin-limits.test.ts \
  server/connect/phone-signin-limits.test.ts \
  server/me/holder-session.test.ts \
  src/home/credentials.test.ts \
  src/home/estate-services-commons.test.ts \
  src/home/federated-mailbox-grant.test.ts \
  src/home/sign-in-email.test.ts \
  src/whitelabel/sign-in-methods.test.ts || result=$?
wait "$runtime" || result=$?
exit "$result"
