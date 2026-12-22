# Home source release and distribution

This change covers Home browser notices, the spec 400 runtime container and the spec 448 demo boundary.
It does not change deployed settings, custody, or account permissions.

1. Every Home footer links to a public text asset with Lucide and Feather permissions, the EPL-2.0 license and
   matching-source directions for the shipped ELK layout library, and Apache-2.0 for the two RealtimeKit packages.
   Verify these against the pinned versions. Repeat the bundle review for each release.
2. The standard runtime image installs only the AP runtime, its ACP stub and their dependencies. A separate
   operator-selected image may add the Claude tooling after review of its terms. Only a member configured for
   that command can receive its provider credentials. An unsupported command must fail visibly.
3. Require the explicit development stage and demo flag before any roster access. Preserve existing
   isolated development workflows. Treat demonstration identities as public. Real privileges require off-chain
   and on-chain review and revocation by their owners.

Acceptance checks cover notice integrity, command selection, credential isolation and production demo refusal.
No deployment, chain call, secret lookup or change to a shared account belongs in this work.

The tracked demo roster carries public metadata only. A script that signs as a persona must take an explicit
operator-supplied roster path and refuse the public file. Local provisioning writes owner-only keys to the
ignored development roster. Removing keys from the current tree does not withdraw earlier disclosures.

## Evaluation data

The public API for built-in test sets and every report rendered by the Home must use only material approved
for public redistribution. The source release includes 27 authored Home sets, one synthetic regression set,
a clearly labeled fictional skill report, and empty histories. Retain comparisons from uploaded files or an authorized library.
Never include captured prompts, transcripts, run logs or prior estate reports in the source or browser build.
Test manifest and replay agreement, criterion digest, excluded set lookup and report rendering.

## Local Anvil configuration

The development generator and local persona provisioning use an operator-selected Anvil deployment
manifest or the existing local checkout path. Reject other network labels, chains other than 31337
and non-loopback endpoints before writing files or using credentials. Generate local secrets once,
keep the same values on subsequent runs and share them only between the intended components.
The pre-funded Anvil relay is a public test account. Keep generated files owner-only and preserve
unrelated local settings. Removing the private local roster must also turn off the demo signer.
Require a numeric generation 5 manifest for a new deployment. An existing local generation 4
record may still be used. Validate nonzero authority addresses and the supplied session epoch
against the manifest. Pass the same generation to all local services. Fail before writing settings
if the selected generation conflicts with an existing setting. Use temporary fixtures for offline acceptance tests.

### Evaluation provenance and packaging checks

Keep the public comparison catalog restricted to reviewed Home data and independently written examples. Require a fixed inventory and content hashes for each release. Check both source and generated browser and server files for references to excluded datasets, their benchmark identifiers and known source text. Do not copy historical data into the checks. Replace domain-specific test scenarios with fictional venue and workshop examples while preserving the behaviors under test. Remove obsolete record scopes from new grants and runtime effect writes without broadening another scope. Local checks must not silently select a sibling skills repository. The public catalog is read-only. The experimental comparison runner is unavailable.

Review packaged executable and browser dependencies separately. Supply the applicable notices, links to corresponding source and instructions for replacing bundled libraries. Never put optional commercial tooling in the default runtime image. Document image distribution limits and verify the default build context.

## Install without the evaluator

Build from a frozen lock using the public npm registry. The evaluator must be absent from the CLI,
application and every transitive installation. See [optional experiments](optional-experiments.md)
for the scoring boundary and [reviewed dependencies](reviewed-runtime-dependencies.md) for the
temporary source patches. Check the installation and notices before distribution. A failed install
must never trigger an automatic substitution or a change of registry.

The snapshot omits operator Worker configuration. Start with `wrangler.example.toml` and provide
your own bindings, routes, migrations, environment values and accounts. Treat any demonstration
addresses or identifiers as public. A local test cannot establish that a past key was revoked.

### Frozen installs and demo signing

- Require an explicit frozen lockfile and disabled lifecycle scripts for Home and Town workspace
  installs from CI, the generated starter verification and Home's normal hosting build. Preserve
  npm ci in both containers. Check install policy before CI installs dependencies. Only a freshly
  generated app without a lock may first resolve a lock with scripts off and no packages installed.
  Consume that lock in a separate frozen install. Never update an existing lock automatically.
- A demo account carrying a system role requires the separate exact development opt-in before
  creating a demo session, provisioning or using its key to sign, including through a secondary
  server route. Apply this at the signing boundary as well as before issuing the session.
  Keep all demo keys recognizable as demonstration keys for provenance. Test refusal with local
  rosters and an in-memory chain. Tests do not change existing credentials or revoke grants.

## Supplemental notices

Keep version-specific notices omitted by automated package scans in the curated
notices. Deliver them alongside the generated appendix. Verify the package
versions, license elections and upstream notices on each dependency change.

### Operational demo and deployment checks

Respect spec 448 §D for intentionally declared development estates. Only an explicitly
declared development estate may enable its demo services. Refuse unsafe flags and
demo credentials in the top-level Worker defaults, production settings, undeclared
targets and the Home build environment. Never store demo keys in plaintext Worker
bindings. Check the parsed Worker configuration as well as the invoking environment.
Keep Anvil-only settings in ignored local files and preserve explicit one-click
development declarations. A stale-tree override must never bypass these checks.

Check the protected branch and successful push CI for the same commit before the
credentialed estate workflows proceed. Test locally with synthetic declarations,
Worker settings and process environments. This does not verify hosted secrets, branch
protection, identity roles or deployed configuration.

### Runtime authorization on every request

Apply spec 448 rules 1–3 to the release candidate. A positive demo custody result is valid only
for the decision that read it. Require a current affirmative answer for every new request, including
after revocation or a reader outage. Apply the estate's existing session provenance cutover to unmarked
relying-app tokens as well as Home sessions. Preserve normal post-cutover sign-in.

Connector reads require a verified, nonzero Smart Agent address. A named holder and any resolved name
must identify a valid, nonzero account before consulting stewardship or loading a credential. Require
affirmative stewardship for third-party reads. For a write, continue to require a matching verified
mandate delegator. Cover refusal and normal use with synthetic identities and local storage.

### Vault binding recovery inventory (D-P1-3)

Keep a private recovery inventory for a specifically selected Home estate. Use a single
read-only statement so the row counts and the rows come from the same snapshot. Capture all
binding fields, including nullable legacy authorization digests, permanent revocations and
spent revocation nonces from migration 0016. Preserve case-sensitive key references and
signed authorization text exactly. Inventory files and checksums stay outside source
checkouts, accessible only to the operator.

Before publishing a new local inventory, validate its structure and counts, required
values, owner and server relationships, unique primary keys and revocation consistency.
Refuse missing tables, partial data, empty binding sets or failed query results. Use a
standard file checksum to detect changes on a later offline validation. Report only
aggregate counts or bounded reasons. Exercise the exporter with a local stub and
synthetic data only. A successful check does not establish freshness, authenticity,
availability of the referenced keys, or readiness to restore. Scheduling, independent
retention, reconciliation of later revocations and recovery rehearsal remain operational
requirements.

#### Isolated recovery rehearsal

Exercise migrations 0008 and 0016 using an empty in-memory SQLite database. Require the
intended estate, independently recorded inventory digest and deployment context. Verify
the wire hash on every authorization and each available signed-content digest against
the selected chain and manager. Never invent a digest for an older record or approve an
authorization from a match. Preserve all columns, permanent withdrawals and used nonces
through readback. Report counts only. No network call, private key, persistent output,
database target or live restore is permitted in this tool. Previous recovery points and
data must be retained if any check fails.

### Production signing and identity continuity

For NEW-C2 and D-P0-1, require a managed relayer and envelope provider and a bound subject-to-account
map on the production Worker. Check dedicated relay overrides and reject raw relay credentials, local
envelope overrides and missing production providers before use. An incomplete named remote envelope
backend must never select local storage. Keep relay and envelope settings independent of the existing
OIDC custody root under spec 441 D4. Never move, regenerate or reassign that root during a release.
Do not log sensitive provider errors or recorded subject addresses. Preserve explicit development
settings. Test configuration and identity drift with in-memory doubles only.

### Runtime checks for relying apps · 2026-12-19
After verifying an ID token locally, the runtime must confirm its current status with Home on
each use. This includes client registration, demo eligibility and session termination. Use only the
configured HTTPS broker origin, no redirects and no cache. A failed check denies access. Require
an affirmative response, reject invalid or future issuance times outside the one-minute allowance,
and leave owner-only and per-app authorization checks in place. Roll out Home's session-status
route before the runtime. A broker outage pauses relying-app requests.

### NEW-C2 · Keep the estate root and remove the broad local signing permission

Spec 441 D4 keeps person custody with the estate. Disable `A2A_ALLOW_LOCAL_MASTER_KEY` (false or absent) on each
declared runtime. Use only explicit subject derivation with the existing separate root, declared
local subject provider, managed envelope and relay providers and audit sink. Operations must stop
if these conditions fail. The general local signer and local session wrapping remain disabled.
Do not move custody to a new provider or change any authorization, stored mapping or key material.

Production must reject missing provider details, development protection levels, raw relay or
interactions keys, an unsupported relay, a stale local override and an ambiguous custody backend
before a request can act. Check actual Worker bindings as well as static declarations. The
development workstation with a declared local relay remains available for synthetic tests.
A single setting change on an older runtime could strand residents. Ship the scoped signer and
configuration together. Compare account inventories before and after. Retain a known-good version.
