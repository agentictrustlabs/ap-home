# 470 · One Home and person A2A before account deployment

A person signs in once. Home renders the same portal, Today route and profile editor for the same account throughout its lifetime. Account deployment changes which operations can run. It must never be a side effect of loading Home, reading, saving, authorizing a profile or refreshing a page. Custody changes and on-chain writes still require explicit deployment.

## Contract

1. Resolve a reserved session through the cookie broker before mounting the portal. Require matching principal, current method and unexpired session. Keep regular bearer restoration, auto-enrollment, general signing and write recovery unmounted in that state. The one automatic grant in Home covers only the signed-in owner's profile, as defined in [profile access](470-person-profile-access.md). Expiry or account changes tear down the view. The session broker accepts only summary and logout after sign-in.
2. Send owner requests to the existing person A2A endpoint at `/a2a/interactions/{address}/{op}`. A reserved request carries the same-origin session cookie, the selected principal and an explicit reserved session header. The per-person Interactions object checks its own principal and uses the existing audit chain. Reject ambiguous authentication, cross-origin input, unknown fields, other resources, oversize input and unavailable dependencies. Never retry through another authentication path.
3. Validate session and entitlement in the gate on each operation. Bind approval of access to `vault:impact-profile` to this session, agent, estate, exact actions, person service and expiry. The account verifier checks ERC-6492 in simulation. Vault checks the proof and uses the owner's existing encrypted profile, with revision checks. A signature check alone grants no access. See [grant](470-person-profile-access.md), [Vault](470-person-profile-vault.md) and [editor](470-one-person-profile.md).
4. Personal records and limited display-name grants use this same A2A ingress. Preserve private record scopes, the existing post-deployment read-only archive and all earlier data. The old private profile is read-only. Moving information into the ordinary profile takes an explicit edit and save.
5. Show only available actions. Existing Home sessions keep their current authentication and routing. The two proof paths must never mint one another's credentials.

## Release checks

Test both modes, blocked cross-owner and expired calls, refusal at the old writer, malformed proofs and replies, conflicting updates, read-back after reload, and absence of chain writes. Release compatible gate first, then the person runtime, Vault and Home. Verify a fresh session against the actual AP1 routing and undeployed account state.
