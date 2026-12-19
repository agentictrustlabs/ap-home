# Home evaluation data

The Lab at `/developer/evals` displays illustrative reports. The experiment
runner is unavailable in this build.

- **The catalog** contains one synthetic example and 27 Home sets of authored
  test sentences. The example tests a membership lookup and an unsupported
  physical task. The additional sets assume the sample estate's roles. Use
  only isolated development identities and data for comparisons.
- **Skill selection** uses an illustrative report based on the example set.
  The outcomes are fictional. **Techniques** shows two example study plans.
- **Acts** retains the Home case definitions and checks without run history,
  deployment notes or actual judgments. **Live gates** starts empty.

The comparison page accepts no submissions. Keep transcripts and evaluation
archives outside this source tree. See [optional experiments](../../../../specs/optional-experiments.md)
for the boundary between these examples and a private experiment deployment.

## Publishing changes

The unauthenticated `/connect/eval-sets` routes serve the allowlisted sets.
Reports imported from this directory also become browser assets. For new public
examples, verify rights to the prompts, reference answers and fixtures. Review
them for identities, contact details, secrets and prior interactions. Update
the import allowlist, manifest and distribution tests together. Verify replay
digests against their original criteria. Do not change a registered digest to
force a mismatched set to pass.

This release omits the 19 external sets and the historical assessment
and deployment reports. It also omits Home acts 1 and 4-ux from the public
catalog because their stored replay digests differ from their criteria.
Earlier repository snapshots retain the originals. Rebuild the Home from
a clean output directory and purge obsolete public caches when replacing
a deployment.

Run `pnpm --filter @ap-home/home exec vitest run src/evals/distribution.test.ts`
from the repository root to check the public catalog and report data.

The root release check pins the catalog, imports and display data in
`scripts/check-home-release.mjs`. Only refresh the digest after reviewing
every changed file. Its hash includes sorted, slash-separated relative names
and file contents normalized to LF, each followed by a zero byte. It skips
this README and the distribution test. The check also scans source for known
excluded identifiers. Run `node scripts/check-home-release.mjs --build` after
a clean production build to include server and browser outputs. Then run
`node scripts/check-home-release.mjs --distribution DIRECTORY` on the unpacked
source snapshot. Keep dependencies, archives, native libraries and server
bundles out of that snapshot. Pattern checks supplement manual review and
cannot establish ownership or detect every rewrite.
