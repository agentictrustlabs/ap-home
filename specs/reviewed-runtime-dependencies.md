# Reviewed runtime dependencies for the private Home candidate

Before approving Home's private candidate, test its locked runtime against
the reviewed Core approval and signing-audit fixes (A1202-H-9 and ARCH-H5).
Preserve the exact registry pins, archive integrity and original dependency
graph. Use pnpm's version-specific patch support. No aliases, install-time
builds, unpublished version labels, generated bundles or registry changes.

Generate minimal JavaScript and declaration diffs by compiling the pinned
source before and after the reviewed security changes. Verify the original
JavaScript against the frozen package bytes. Detach changed files from stale
source maps. Preserve unrelated files and exports. Record exact source and
artifact hashes, verify the lock and check the installed files. Test release
and refusal through the actual runtime imports in a clean offline install.
A missing patch, time-of-install drift or a stale copy under a matching
version must fail verification.

This is a temporary private backport. Retire the patches with the reviewed
package upgrade and repeat the clean install and runtime checks. The separate
evaluation dependency review and approval for distribution still apply.

## Reproducing the private review

The exact revisions and affected files are in `patches/runtime-review.json`.
Home installs the unchanged published versions and archive digests recorded
in `patches/runtime-bases.json`. The security delta starts after Core
`cccdb7fa3` and currently ends at `3f515cc08`. It includes the plan-step
provenance change for A1202-H-5 in coordination and orchestration. The harness
base predates a browser export refactor. Only the security changes are merged
into its pinned source at `73788992a`. A conflicting edit stops generation.

With the private registry artifacts already cached and pnpm 9.15.0, run from
a clean candidate checkout using Node 24 and the pinned TypeScript 5.7.3.

```sh
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm check:foundation
pnpm --filter @ap-home/agent-runtime exec vitest run test/runtime-security-backports.test.ts test/audit-448-h5-arrival-marked.test.ts test/audit-h9-second-party.test.ts test/audit-448-h9-self-acting-ladder.test.ts test/audit-448-m1-standing-approval.test.ts test/audit-448-m2-handoff-approval.test.ts test/audit-h6-required-d1.test.ts test/audit-h10-required-chained.test.ts test/kms-backend-selectors.test.ts
```

With an installed Core checkout containing the reviewed commits, run
`python3 -B scripts/render-runtime-patches.py "$CORE"`. This optional
maintainer check reads committed sources, builds the original and patched
trees in a temporary directory and checks the resulting diffs and digests.
The installed package bytes are checked independently by
`pnpm check:foundation`. Without node_modules that command only checks
the release inputs. New or changed files omit stale source map links.
Original package maps remain untouched. The tree digest covers each
extension separately in sorted relative path order, hashing each path,
a NUL byte, the lowercase SHA-256 of the contents and a newline.

A reviewed update uses `--write --revision` followed by the full reviewed
Core commit ID. Inspect the resulting source list and diffs before refreshing
the pnpm lock through the approved registry and updating its digest in
the notices. Keep the original evaluation hold. A cached frozen install
can succeed even when the metadata needed to *resolve* that private archive
is absent. A public install cannot currently be reproduced.

To retire the backport, move all affected pins together through the standard
`ap upgrade` process after the fixed packages are released. Remove their
`patchedDependencies` entries, patches and renderer, adapt the installed
byte checks to the new archives, refresh the lock and notices and repeat
the tests above. Reverting to the original unpatched packages reopens the
security gaps. The tests use synthetic inputs and local signing only.
