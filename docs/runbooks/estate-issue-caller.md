# Estate Connect issuance caller

> This caller is for an estate that issues through the shared key service. An estate on the estate station (Ring 0 spec 465) issues through the station's authority on the operator's host and has no `<estate>-issue` caller. See [Where each signature is made](connect-credential-acts.md#where-each-signature-is-made).

Run this post-build step on the town operator host for each approved estate. The operator binds `<estate>-issue` for the existing Connect key `issuer-key:vc-jose:<estate>-connect-1`. Its only operations are public key reads and signing under `ES256_ISSUE_SHA256`. Every signature needs independent evidence for the exact issuance input. The bootstrap caller `<estate>-issuer` keeps `ES256_STATUS_SHA256`. No request, owner package or sibling deployment carries the issuance token.

## Before enabling renewal

1. Complete the issuer and town accreditation steps. Publish the signed VC-JOSE facet for `urn:ap:EstateMembership`, switch the issuer to vault status, and configure the [external evidence authority](credential-evidence.md) for this key and type. Bind its `CREDENTIAL_EVIDENCE` secret in the estate runtime. The town grant covers the estate. The authority still verifies the Connect delegation and a current membership order on each issuance.
2. Use a protected release of ap-home. Install its exact dependencies with `pnpm install --frozen-lockfile --ignore-scripts` in a clean, read-only checkout. Pin the full commit and the deployed runtime script etag. Keep the operator, its Azure run-command session and Cloudflare write permission outside the estate checkout and its build job. The Cloudflare account must be the approved one for that estate. Owner-hosted estates require an operator authorized for that account.
3. Verify the town's shared AKCS deployment against the approved executable digest. The operator compares both the CLI and the running `akcs.service` executable to this digest on every VM command. The [town profile](../../scripts/estate-oneclick/towns/faithchain.json) identifies the existing operator VM and pilot JWT issuer. This path requires the AKCS release with signing-purpose readback and mandatory per-input issuance evidence, a CVM-wrapped key, Python 3, Bash and OpenSSL. Legacy deployments without purpose readback stop before a lease can be installed. The current operator CLI reports operations, purposes and signing purposes. Verify the evidence and audience settings during enrollment and test refusal for a withdrawn grant. A successful public-key read alone cannot establish evidence enforcement.
4. Install one operator-owned profile outside the tree, readable by the operator alone. Fill the fields below from the approved request and public deployment records. `tenantLabel` is the exact output of `estateTenantLabel(town, chainId, approvedRequest)` from the [build ceremony](../../scripts/estate-oneclick/kms.mts). Use the original owner public key and request identity. `agent` is the estate Smart Agent and `issuer` is its separate interactions service agent. `keyId` is the AKCS key UUID. `pins` is the matching map from `TOWN_ACCREDITATION_PINS`.

```json
{
  "revision": "<40 lowercase git hex characters>",
  "akcsSha256": "<64 lowercase SHA-256 hex characters>",
  "target": {
    "town": "example-town", "estate": "example-estate", "requestId": "req_abc123",
    "tenantLabel": "estate-<32 lowercase hex characters>",
    "chainId": 123, "epoch": "ep_<16 lowercase hex characters>",
    "registry": "<lowercase attestation registry address>",
    "agent": "<lowercase estate address>", "issuer": "<lowercase Connect address>",
    "keyId": "<vc-jose key UUID>", "kmsOrigin": "https://keys.example",
    "accountId": "<Cloudflare account id>", "runtimeEtag": "0x<64 lowercase script etag hex characters>"
  },
  "pins": { "example-town": { "chainId": 123, "epoch": "ep_<16 lowercase hex characters>",
    "registry": "<same registry address>", "policy": "<town policy digest>",
    "endpoint": "https://town.example/v1/estate-accreditation",
    "key": { "kty": "EC", "crv": "P-256", "x": "<public x>", "y": "<public y>" }
  }}
}
```

## Preview and activate

The preview validates the target offline. The operator uses its existing Azure CLI identity and scoped `CLOUDFLARE_API_TOKEN` for the write.

```sh
pnpm estate:issue-caller /etc/ap-operator/estates/example-estate.json
pnpm estate:issue-caller /etc/ap-operator/estates/example-estate.json --run
```

The operator verifies the active Worker, reads fresh signed accreditation, then binds once and reads back the exact grant. Each renewal uses the town's existing CVM mint command with a one-hour lifetime. The VM encrypts its reply to a disposable operator transport key. AKCS authenticates the token on a public-key read. A mismatched key, caller, runtime version, tenant, or renewed accreditation stops the write. The operator updates only the runtime's `AKCS_CREDENTIAL_ISSUE_TOKEN` via [Cloudflare's script secret API](https://developers.cloudflare.com/api/workers/secrets/methods/update/) and verifies the active binding. Serialize runtime releases with this operation. Update approved pins when releasing new code.

## Keep it current

The [example service and timer](../../scripts/estate-oneclick/operator) use Node 24, an existing protected Azure CLI session and an operator-only environment file containing the Cloudflare token. Adapt the operator user, paths and credential source to the host. Install both unit files into `/etc/systemd/system` and start the timer only for an approved profile.

```sh
systemctl daemon-reload
systemctl enable --now ap-issue-caller@example-estate.timer
systemctl status ap-issue-caller@example-estate.service
```

Renewal runs every 20 minutes. Alert on a failed service or fewer than 20 minutes of lease remaining. A failed preflight leaves the previous binding unchanged. A missing confirmation after a write requires a deployment readback before retrying. For emergency withdrawal disable the caller in AKCS and withdraw the order grant immediately, then stop the timer and remove this one secret. Never restore by widening a runtime, status or holder grant.
