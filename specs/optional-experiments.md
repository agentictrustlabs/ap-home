# Optional experiment runner

Home can serve ordinary requests, provenance records and signed assessments without a scoring
engine. Use the reviewed observations API for those records. Keep the catalog and illustrative
reports available for inspection. Verify the catalog, digests and answer-key correspondence
locally. Display the runner as unavailable and never submit an experiment from this build.

Retain the `ExperimentDO` export, existing bindings, per-agent naming and migration history.
Experiment submission, polling, record reads and cancellation return an explicit unavailable
response. Refuse unauthenticated internal requests. Do not read, mutate or publish historical
jobs. Alarms cannot invoke a model, call the harness or schedule another case. A legacy capture
setting cannot enable this runner. Keep the restrictions on marked requests intact.

The public tests exercise refusal on the Worker routes and task object, the empty upload
surface, catalog integrity and standalone outcome and rubric validation. The private
`experiment-job.test.ts` and `experiment-run-facts.test.ts` suites cover submission,
progress, failure attribution and run isolation. Their runner-specific cases stay with the
archived implementation. A passing public suite makes no claim about those private behaviors.

## Private operator procedure

Private Home revision `8be09b302fe8a32f66d848af9d19c1b9a98514ec` retains the original job
parser, scoring and capture adapters, runner, UI and associated tests. Keep those components
and their dependencies in a separately installed, reviewed deployment outside this workspace.
Do not distribute the historical build or enable it by changing an environment flag. Restoring
that functionality requires rights and dependency review, a separate lock and notices, and
revalidation of session and steward checks, agent isolation, capture policy, provider limits,
redaction, alarm lifecycle and all original job and scoring tests. Review and drain active jobs
before switching builds. An alarm consumed here leaves any stored progress unchanged and
does not automatically resume after a later deployment.

## Installation and operational tests

The frozen install keeps the public developer kit's optional peer declaration inert.
An exact deletion override removes the obsolete dependency from the published Node
conformance package. A reviewed patch replaces the old fixture and removes the import
and manifest edge. The companion provenance patch adds the standalone observations
entry. Before upgrading to new published versions, verify their contents, rerun the
conformance and assessment suites, and retire these two patches and the deletion override
together. A historical scorer or local review version in any resolved package fails CI.

The original nightly `pnpm check:live-gates` retains its operator-controlled preparation.
`pnpm live-gates` and `pnpm check:live-gates:runner` never prepare or renew personas.
Selected gates may still contact live services and perform operations. For local regression
testing use `pnpm test:release-tools`. That command uses synthetic inputs.
