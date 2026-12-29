# Restricted workspace consent

Spec 455 lets a signed-in person approve one workspace session while their account remains undeployed. A receiving workspace must independently verify its own grants and role checks before acting. Ordinary site login, deployment, invitations, membership issuance, transfers and publishing remain separate.

## Installation

Leave `PRIVATE_WORKSPACE_CLIENTS` unset on the private agent gate to disable issuance. Neither private sign-in nor a deployed site's OAuth registration opts a client in. The setting belongs on the private gate Worker only. Keep it out of browser configuration.

For a reviewed client, supply a JSON array of objects satisfying [workspaceClient](../../apps/shared/src/workspace-session.ts).

| Fields | Review |
| --- | --- |
| `issuer`, `town`, `chainId`, `epoch`, `factory` | Match the active estate settings and pinned generation. Stale pins prevent approval and subsequent use. |
| `client_id`, `clientName`, `redirect_uri` | Use a unique client ID as the audience. The exact HTTPS callback has a distinct origin from Home and no query, credentials or fragment. |
| `workspace`, `governor` | Use distinct lowercase deployed addresses for one workspace and its governing organization. |
| `operations` | List only actions the client and receiver explicitly support. Every action appears in the Home review. Use concrete operation identifiers. |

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

An Estate Member credential alone confers no organizational membership. People without both existing grants need a separately approved invitation and consent flow. This interface cannot issue a membership, assume stewardship or lift Salt's domain-specific disclosure and approval checks.

## Review existing approvals

Open `/workspace-access` at Home to see outstanding approvals for the current owner and configured clients. The same-origin `list` operation accepts an empty object with the private cookie and header. It shows the original approved scope from the encrypted vault, even if a registration subsequently changes. It never returns credentials, signatures or membership evidence. A pending code may also appear until its short expiry. The list alone cannot authorize an action. An incomplete metadata read still permits withdrawal by client ID. Withdrawing or signing out is an off-chain operation. A shared link cannot cancel access by itself.
