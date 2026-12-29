# Restricted workspace consent

Spec 455 lets a signed-in person approve one workspace session while their account remains undeployed. A receiving workspace must independently verify its own grants and role checks before acting. It can also accept a specific invitation when the governor and the private gate both enable that option. Ordinary site login, deployment, issuing invitations, transfers and publishing remain separate.

## Installation

Leave `PRIVATE_WORKSPACE_CLIENTS` unset on the private agent gate to disable issuance. Neither private sign-in nor a deployed site's OAuth registration opts a client in. The setting belongs on the private gate Worker only. Keep it out of browser configuration.

For a reviewed client, supply a JSON array of objects satisfying [workspaceClient](../../apps/shared/src/workspace-session.ts).

| Fields | Review |
| --- | --- |
| `issuer`, `town`, `chainId`, `epoch`, `factory` | Match the active estate settings and pinned generation. Stale pins prevent approval and subsequent use. |
| `client_id`, `clientName`, `redirect_uri` | Use a unique client ID as the audience. The exact HTTPS callback has a distinct origin from Home and no query, credentials or fragment. |
| `workspace`, `governor` | Use distinct lowercase deployed addresses for one workspace and its governing organization. |
| `operations` | List only actions the client and receiver explicitly support. Every action appears in the Home review. Use concrete operation identifiers. |
| `membership` (optional) | `profile-pair-v1` enables invitation review and the reciprocal profile read below. Omit it for clients that use an existing relationship. |

Native Homes use their existing `PRIVATE_AGENT_GATE` binding. External Homes use the existing authenticated gateway and private server credentials. The account runtime, private vault, gate, any gateway and Home must all implement this protocol before configuration. A missing component refuses access. Do not put session tokens, callback codes or proof material in logs, storage visible to the browser, or URLs beyond the one-time authorization callback.

## Handshake

All endpoints below accept JSON POST at `/connect/workspace-session/`. Responses are uncached. Failures return a generic refusal.

1. The workspace generates a short-lived invocation key, random state and PKCE S256 verifier. Keep them in the requesting tab’s memory or the registered backend. Open Home at `/workspace-access` with the [workspaceRequest](../../apps/shared/src/workspace-session.ts) fields. The invocation key address goes in `session_key`.
2. Home calls `review` with `{request}`, displays the registered origin, workspace, governor, owner, actions and expiry, and waits for a deliberate choice. Approval sends `{request, review}` to `approve` within 120 seconds. Only the same private Home session may approve the reviewed details. Home can call `withdraw` with `{client_id}` to remove both pending and live access. Return to `/workspace-access?client_id=<registered-id>` to withdraw without requesting a new session. All three calls require the same Home origin, the private cookie and `x-home-private: reserved-v1`.
3. The approved redirect carries only `code` and `state`. Check state and redeem once within 60 seconds. The server sends `{client_id, redirect_uri, code, code_verifier}` to `token`. Keep the returned `sessionToken` out of JavaScript. A server can keep it in its own session store or use a short-lived Secure, HttpOnly, SameSite cookie confined to its workspace routes. A browser signer needs only the token hash. Server requests exclude browser cookies, Origin and Authorization headers, and must reject redirects.
4. For each invocation, send `{sessionToken}` to `status`. Compare every scope and checkpoint with the receiving deployment. An active response means the private Home enrollment, login and ERC-6492 consent are current. Consent expires with the original login, at most 15 minutes. Each new approval replaces the prior session for that owner and client.
5. Request `related-orgs` with the same server credential. A successful response projects one existing member relationship with the registered governor. It includes only the organization's read grant for its shareable profile and the person's reciprocal read grant for their governor-specific profile. Home filters record scope, time, value and direction. The receiver must independently verify both signatures, the account configuration, live revocation, current membership, playbook, targeted service wire and per-invocation proof with atomic replay protection.

## Boundaries

Only email and Google private sessions backed by existing Home custody can approve this profile. The gate seals a purpose-specific approval in the owner's vault. The session index retains commitments and an encrypted routing address. Logout, expiry, withdrawal, deployment, enrollment drift or an unavailable verifier prevent subsequent use.

## Accepting an invitation without deploying

An Estate Member credential alone confers no organizational membership. A separately reviewed governor must opt in to `workspace.member.consent` for this issuer, chain, client and workspace in [the runtime registry](../../apps/agent-runtime/src/workspace-playbook-readers.json). This release adds no such registration. It supports only the pinned `demo-mcp` vault. An unavailable governor, missing grant, changed invitation or unsupported deployment refuses the request. The paired flow never falls back to the related-organizations index.

1. The governor has already invited this exact reserved address. Home reads the live invitation and membership from the governor's vault. The deployed governor must have granted this address a valid, unrevoked read of `vault:org.profile`. Review changes no membership.
2. Home presents **Join** for a pending invitation, or **Renew** for a current membership established by that invitation and client. Approval must echo the reviewed `membership` action (`join` or `renew`). Home signs both the reviewed consent and a zero-value, temporary read of `vault:member.profile:<governor>` for that organization with ERC-6492. Neither form supplies a delegation. The earlier of the invitation deadline and Home session expiry bounds both authorizations.
3. The governor independently verifies both signatures and the addressed invitation. A join records an ordinary member in its vault. Renewal cannot create, reopen or overwrite a membership. A household, staff role, program link, generic credential or unrelated membership cannot substitute. The member's vault holds the workspace authorization. The session index holds no signatures.
4. Code exchange, status and membership projection check the current governor records and the sealed proofs. A replacement or ended membership stops access. The workspace still checks its own playbook, service delegation, roles, entitlements, disclosure rules and live authority on every operation.

Home's invitation tool may attach the governor's approved half of a separate `has-member` credential. The restricted flow accepts only a matching offer without extra terms. It verifies that approval in addition to the live invitation grant. Joining leaves the optional credential unsigned by the member. It cannot supply a portable credential or presentation. Changing the offer invalidates the review.

Joining and authorizing a session have different lifetimes. A lost response after the governor records a join can leave membership in place without a session. Review again to check. Withdrawal blocks subsequent use of this workspace session. It does not resign membership or revoke a separately delivered signature on chain. The temporary read is bounded by its signed expiry. No transfer, delegation to staff or transaction is authorized.

## Review existing approvals

Open `/workspace-access` at Home to see outstanding approvals for the current owner and configured clients. The same-origin `list` operation accepts an empty object with the private cookie and header. It shows the original approved scope from the encrypted vault, even if a registration subsequently changes. It never returns credentials, signatures or membership evidence. A pending code may also appear until its short expiry. The list alone cannot authorize an action. An incomplete metadata read still permits withdrawal by client ID. Withdrawing or signing out is an off-chain operation. A shared link cannot cancel access by itself.
