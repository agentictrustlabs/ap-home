# Federation email authority

The operator installs `email-server.mjs` with Node 24 on an isolated service account. The private listener accepts only `POST /v1/email-authority/holder`, `/issuer` and `/vault` on 127.0.0.1 port 8792. Give each adapter in `apps/agent-runtime/wrangler.email-authority.toml` a dedicated private VPC service binding or an individually authenticated Access tunnel, a distinct caller token and only its named decision binding. Configure request limits, no caching and no request or response logging. Restrict IMDS to the authority service and restrict its managed identity to Key Vault sign on the pinned versions.

Build offline with Node 24 from the project root.

```sh
node apps/agent-runtime/scripts-build-email-broker.mjs /private/build/email-broker
```

Set `NODE_EXTRA_CA_CERTS` to the operator's pinned infrastructure CA file. Keep TLS verification enabled. Set `EMAIL_POLICY_DIR` (default `/etc/ap-email`) to a private read-only mount and `EMAIL_LEDGER` (default `/var/lib/ap-email/authority.db`) to a persistent SQLite file with one writer. Run `node email-server.mjs --initialize` once to create an absent ledger, then `node email-server.mjs --check` and `node email-server.mjs`. A restart preserves consumed approval identifiers.

## Private operator inputs

- `exchange.token` contains the broker's separate bearer for the restricted workload issuer. The broker sends a 30-second request to `https://10.60.1.5:9447/v1/email-workload`. Validate the infrastructure certificate and separately pin the issuer's Ed25519 verification key.
- `callers.json` is an array with one entry per role `holder`, `issuer` and `vault`. Each entry contains `role`, `tokenHash` (64 lowercase hex SHA-256 characters over the UTF-8 caller token), `validFrom` and `expiresAt` (Unix milliseconds). Store the original 43–256 character base64url tokens as separate Worker secrets. Rotate the file atomically.
- `broker.json` contains `workload` and `pins` as defined in [email-workload](../../apps/agent-runtime/src/evidence/email-workload.ts) and [email-broker](../../apps/agent-runtime/src/evidence/email-broker.ts). Use exactly these public fields.

```json
{
  "workload": {
    "mode": "pilot",
    "issuer": "https://ap1-email-workloads.faithnet.internal",
    "audience": "ap1-email-workloads",
    "kid": "akcs-pilot-1",
    "publicKeyJwk": {"kty":"OKP","crv":"Ed25519","x":"<public x>"}
  },
  "pins": {
    "baseUrl": "https://email-kms.agenticprimitives.net",
    "site": "<object from HOLDER_SITE>",
    "profile": "<object from EMAIL_ISSUER.profile>",
    "holderKeyId": "<AKCS key UUID>",
    "credentialKeyId": "<AKCS key UUID>",
    "receiptKeyId": "<AKCS key UUID>",
    "vaultKeyId": "<AKCS key UUID>",
    "holder": "<object from HOLDER_KEY>",
    "receipt": "<object from EMAIL_ISSUER.receipt>",
    "evidence": {
      "issuer": "https://presentation-release.faithnet.internal",
      "audience": "akcs-pilot-evidence",
      "managed": {"keyUrl":"<versioned AKV key URL>","clientId":"<managed identity client UUID>","publicKeyJwk":{"kty":"EC","crv":"P-256","x":"<public x>","y":"<public y>"}}
    }
  }
}
```

Each private Worker gets a distinct secret `BROKER_CALLER`. Bind `BROKER_VPC` to the tunnel at `http://127.0.0.1:8792` and omit the Access settings. For an Access deployment omit the VPC binding and configure a pinned HTTPS `BROKER_ORIGIN` and secrets `BROKER_ACCESS_ID`, `BROKER_ACCESS_SECRET`, `BROKER_CALLER`. The holder has `HOLDER_CURRENT` bound to the estate runtime's `HolderApprovalReader`. The issuer has `ISSUER_STATE` bound to the issuer vault's `IssuerState`. The vault key lease role has no approval binding. The lease is restricted to the single issuer's envelope key and data-key operations by AKCS. Confirm tenant, key purpose, exact allowed operations and caller subject from the operator receipt. Workload JWTs carry no record data.

For publication import `createCustodiedPublication`, `emailWorkload` and `pilotExchange` from `broker-lib.mjs`. Give its `lists`, `tokenLists` and `revisions` options independent token providers for `bitstring`, `token` and `publication`. Use a different versioned managed key and JWKS with issuer `https://email-status-release.faithnet.internal` and audience `akcs-pilot-email-revision` for the revision approval. The private publisher obtains current vault state and finality independently. The public serving Worker cannot choose a revision to sign.

The email workload origin is a logical identifier. Bind the holder's `AKCS` service directly to `ap-federation-email-custody-split`. On the operator VM, use `privateEmailCustody()` from `broker-lib.mjs` as the AKCS fetch transport. It accepts only public-key reads and signing at the pinned origin and connects to the private CVM over TLS. Provide the infrastructure certificates for both the workload exchange and the private custody endpoint in `NODE_EXTRA_CA_CERTS`.
