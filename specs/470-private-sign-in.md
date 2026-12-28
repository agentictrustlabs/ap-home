# Signing in to a reserved agent

Spec 470 · Draft 9 · Home integration · 28 December 2026

A person signs in through Home with email, a passkey or an existing Ethereum account. On a Home with a trusted private gate, **new accounts use ERC-6492 verification by default**. The person gets a private agent with a stable address before its contract is deployed. A returning person with a deployed account continues through the existing sign-in ceremony. The account, chain and initial custodians must match the established deployment plan.

Signing in to a reserved account sends no deployment transaction. The person may later choose a protected deployment process that can incur network fees. Signing in does not fund the account, grant general vault access, link another sign-in method, publish a name or enroll a relying application. Shared verification and credential status infrastructure have their own costs.

## What Home verifies

| Method | Evidence | Account selected |
| --- | --- | --- |
| Email | The existing rate-limited code challenge, using the service configured for this Home | The KMS account for this verified email subject and active rotation. A linked device keeps its existing login path. |
| Passkey | A single-use challenge signed by the selected credential for this exact Home origin, with user presence and user verification | The direct passkey account at salt zero, with the same relying party digest and public key as deployment. Creating a first passkey requires a separate choice. |
| SIWE | A fresh signed message for the exact domain, URI, chain, purpose and single-use nonce | The direct account for the recovered custodian at salt zero. Demo personas keep their existing path. |

The existing endpoints associate each challenge with its issuer, audience and ceremony. Home checks the same-origin answer and selects the verified account. For a new or already reserved account, the private gate independently checks its enrollment, freshness, state, replay and control. A faulty gate, conflicting enrollment or invalid proof ends the attempt. No failure triggers an automatic deployment.

The private gate returns a short-lived, restricted session. Home sets a secure host-only HttpOnly cookie. The reply contains the reserved status and account address. Home creates no ordinary bearer token, recognition cookie, login facet or verified-email owner record. The browser opens [Today](470-agent-home-portal.md) at `/`, where a protected summary restores the session without a second code or signature. Each personal collection uses [scoped record operations](470-private-home-records.md). The elapsed time runs from submitting the final proof to reading this summary. Only a start timestamp crosses the navigation in tab storage and it is consumed once.

## Private page and returning members

A person can also go directly to `/private-agent`. This page requests reserved sign-in explicitly using `X-Home-Private: reserved-v1` on both the challenge and its answer. The explicit and ordinary challenges are separate. The private page rejects bearer-link and return-file requests. Invalid selectors, audience changes, foreign origins and unavailable services cannot change sign-in modes.

The ordinary email form can request an existing Home by sending `X-Home-Return: existing` or a specific chain-qualified agent identifier from a verified locator. An existing private reservation is eligible even without a public name or ordinary login facet. Home requires the independently derived subject to match the locator. A missing reservation cannot be created on this path. A mismatch consumes the code without opening a session. The per-code attempts counter is isolated by a fresh random challenge ID and cleared on success. Address and IP limits still apply.

The direct private page links to Home and offers limited [private agent actions](470-private-agent-service.md). Closing the session uses `POST /connect/private-agent` with the private header and logout action. A reserved session cannot replace an on-chain custody session. The deployment choice remains outside sign-in.

## Deployment and verification

An unconfigured Home keeps its ordinary sign-in behavior. Private sign-in requires the trusted gate, its atomic store, the verified custody service, protected enrollment and independent chain readers. Live activation is separate from implementing and testing these routes.

Run from the Home repository root.

```sh
pnpm --filter @ap-home/home exec vitest run server/connect/private-sign-in.test.ts server/connect/email-mailbox-challenge.test.ts
pnpm --filter @ap-home/agent-runtime exec vitest run test/private-agent-passkey.test.ts
node --test apps/home/test/private-sign-in.test.mjs
```

The route checks use disposable credentials and a controlled gate. The passkey checks verify real P-256 signatures and reject changes to the origin, relying party, challenge, verification flags and key. Chromium exercises both ordinary and explicit email entry, the cookie handoff, timing and logout against local test endpoints. These checks do not send external mail or deploy a contract.

## Optional full Home setup

Security offers **Review deployment**. The direct sign-in page also offers **Set up full Home**. Explain the on-chain deployment, possible fees, ordinary Home session, private vault setup and normal estate credential requests. Require affirmative consent and a fresh challenge with the same method. Never deploy on page load, restore, sign-in alone, a URL parameter, an old sign-in code or a session cookie alone. Skip any pending name claim.

Bind each setup challenge to the active private cookie, agent address, method, chain, Home origin, audience and purpose. Require the exact approved address again on completion, independent verification of the fresh proof by the private service, a still-usable private session and the original undeployed enrollment. Refuse mixing ordinary sign-in, private sign-in, existing-only return and setup. Disallow a change of actor or method, a stale proof and a failed or missing service. Do not turn setup into linking another credential or changing control.

For email, hand the verified account and fresh mailbox receipt to the existing custody session and nameless deployment flow. A passkey or SIWE holder signs deployment separately and then authenticates to the deployed account. Confirm the exact address and deployment before opening the deployed portal. Ordinary Home grants, issuance and vault checks continue to apply. Do not promise successful badge issuance or purchase a name.
