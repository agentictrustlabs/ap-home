# Reviewed runtime dependencies for the private Home candidate

Before approving Home's private candidate, test its locked runtime against
the reviewed Core approval and signing-audit fixes (A1202-H-9 and ARCH-H5).
Preserve the exact registry pins, archive integrity and existing dependency
graph except for the explicit evaluator removal described below. Use pnpm's version-specific patch support. No aliases, install-time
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
`cccdb7fa3` and currently ends at `f21724586`. It includes the dedicated subject signer for NEW-C2 and the plan-step
provenance change for A1202-H-5 in coordination and orchestration. The harness
base predates a browser export refactor. Only the security changes are merged
into its pinned source at `73788992a`. A conflicting edit stops generation.

Four packages backport security fixes. Two additional patches expose the provenance
observations entry and replace the Node conformance fixture. Both manifest edits are
hashed. A deletion override removes the obsolete evaluator edge during resolution.
The developer kit's historical peer is optional and must remain uninstalled.
Use pnpm 9.15.0, Node 24 and TypeScript 5.7.3 from a clean checkout. The public npm
registry supplies all registry dependencies.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm check:foundation
pnpm --filter @ap-home/agent-runtime exec vitest run test/runtime-security-backports.test.ts test/audit-448-h5-arrival-marked.test.ts test/audit-h9-second-party.test.ts test/audit-448-h9-self-acting-ladder.test.ts test/audit-448-m1-standing-approval.test.ts test/audit-448-m2-handoff-approval.test.ts test/audit-h6-required-d1.test.ts test/audit-h10-required-chained.test.ts test/kms-backend-selectors.test.ts
```

With an installed private Core checkout containing the reviewed revision and built declarations, run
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

The maintainer renderer recreates the prior conformance declarations using the private
workspace's type information only. The frozen install, normal test run and build require
no private dependencies. Retire the patches only when new official versions support the
same interfaces and all affected tests pass on the published artifacts.
