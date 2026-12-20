# GitHub settings this repository's workflows assume (owner-only)

Workflow files cannot set these; a repository admin must. Until they are set, the controls in `.github/workflows/*`
are advisory (audit P7-4).

## Branch protection / ruleset on `master`

- Require a pull request before merging, with at least 1 approving review; dismiss stale approvals; block force pushes
  and deletion.
- Require status checks to pass: `ci / check` (`.github/workflows/ci.yml`); require branches to be up to date.
- Apply to administrators too. The one-click build (`estate-oneclick`) pushes generated configuration to `master` as
  `github-actions`: allow that actor to bypass the pull-request rule in the ruleset (and nobody else), or change that
  push to a pull request.
- Vercel production deploys from `master`: in the Vercel project settings enable "Only deploy production when checks
  pass" (or move to a promote-after-CI flow), so a red `master` commit is not served.

## Environments (Settings > Environments)

| Environment | Holds (move from repository secrets) | Protection |
| --- | --- | --- |
| `estate-oneclick` (exists) | `ESTATE_WORKER_GRANT` (town steps only), `CLOUDFLARE_API_TOKEN`, `VERCEL_TOKEN`, `ESTATE_FUNDER_PRIVATE_KEY`, `NAMING_CLERK_PRIVATE_KEY`, `BUILD_CALLBACK_SECRET`, `BUILD_STATE_SECRET`, `TOWN_RPC_URL`, `AP_TOWN_PUSH_TOKEN`, `ESTATE_GEMINI_API_KEY`, `ESTATE_INFERENCE_APP_KEY`, `ESTATE_BUILD_KEY` | required reviewers; deployment branches = `master` only; prevent self-review |
| `estate-deploy` (NEW — create it) | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` for `estate-deploy.yml` | required reviewers; deployment branches = `master` only |
| `Production – *` (Vercel-created) | n/a | add the same required-checks / branch rule |

Repository-level secrets are readable by a workflow on ANY branch a write-access account pushes; environment secrets
only by a job that declares the environment and passes its protection rules. After moving the secrets, delete the
repository-level copies. New one-click builds target only the Vercel project's `production` environment.
For existing projects, remove any `preview` access to broker keys, custody secrets, persona credentials and
the production KV integration. Review previous exposure and rotate affected secrets. The target name
on Vercel is independent of the estate's stage. Only an explicitly declared development estate can run demos.

Run `python3 -I -B scripts/check_deploy_safety.py` with Python 3.11 or later before deploying. This parses
the five Worker configurations and the estate declarations locally. Production Worker deployment also
requires a clean checkout at `origin/master` and successful push CI on that commit, checked with the GitHub CLI.
Use the supported deploy wrappers. A direct platform command can bypass repository controls. Confirm the
provider environment protections and inventory the names of existing remote secrets separately.

## Actions

- Settings > Actions > General: "Allow actions created by GitHub, and verified creators" or an allow-list of the
  SHAs the workflows pin; "Require approval for all outside collaborators"; default `GITHUB_TOKEN` permissions =
  read-only.

### Provision access outside the build

For a new hosted estate or the town phase of owner hosting, the key service operator prepares
one approved tenant, the relay and interactions keys, and two scoped worker credentials outside
GitHub. Use the operator provisioning steps in the reviewed town profile. Never put administrator
access to the key service machine, Azure credentials or issuer key material in a deployment job.

In the protected `estate-oneclick` environment set `AKCS_ISSUER_SPKI` to the operator's independently
verified base64 DER Ed25519 public key. Review a single compact JSON grant with exactly these fields.

| Fields | Required content |
| --- | --- |
| `town`, `chainId` | Chosen town name and numeric chain ID |
| `estate`, `requestId` | Approved short ID and request identifier |
| `relayKeyId`, `interactionsKeyId` | Distinct UUIDs verified against that tenant |
| `vaultToken`, `runtimeToken` | Separate issuer-signed tokens for the estate's vault and runtime subjects |

Compare the two key identifiers with the operator's registry and check caller permissions at the service.
Set `ESTATE_WORKER_GRANT_SHA256` to the reviewed lowercase SHA-256 of the exact JSON bytes. Supply the JSON
without a trailing newline as the protected secret `ESTATE_WORKER_GRANT`. Serialize town approvals while
that single grant is installed. Remove it after delivery. A missing or mismatched grant stops the build.
Do not record tokens or the grant in tickets, arguments, repository files or build output.

New static pilot credentials may last at most seven days. Schedule replacement before expiry and allow at
least two hours for deployment. Provision an automated, renewable workload identity before production.
Existing caller tokens and Azure role assignments have separate lifecycles. Confirm continuity, replace old
credentials, revoke obsolete grants at their issuer and remove any remaining repository-level administrative
secrets. Verify a denied operation with the retired identity through the authorized provider review process.

### Check both source revisions before provisioning

The candidate checks the selected Home commit again after setup. When a
Town checkout is needed, use its existing repository credential with
permission to read that repository's Actions results and contents. Confirm
these permissions in staging before promotion. Owner-only Home provisioning
does not need Town access. Preserve the separate operator access path.

The Home builder and the demo rebuild send the tested SHA to Vercel and
wait for that SHA on the same deployment ID. Local rebuilds require an
authenticated GitHub CLI with read access to master and push CI in the
named repository. If the response is missing or differs, check the actual
deployment and the previous healthy revision in the provider console before
retrying. A failed readback cannot undo a deployment. Check automatic
promotions and the generated configuration review separately.

For the request and readback shapes see the Vercel
[deployment endpoint](https://vercel.com/docs/rest-api/deployments/create-a-new-deployment)
and [API schema](https://openapi.vercel.sh/).
