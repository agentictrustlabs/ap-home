# Salt Exchange personal networking at Home

This pilot runs inside the personal agent runtime. A browser signed in to Salt Exchange talks directly to its authorized runtime. Every agent stores its half of a connection, its consent choices, signed offers, prior attempts and delivery state in the person's interaction vault. The Salt Exchange application receives the permitted view. There is no network database or roster of relationships at the application.

Each member **opts in**. A verified Salt Exchange membership, a matching primary personal name, a signed account mandate and an active network vault grant are separate requirements. Existing [friendships](./saltexchange-friends.md) continue to use their own records and signed profile access.

## Build prerequisites

The runtime pins the private Git dependency `agentictrustlabs/ap-network` to release `v0.1.3` at `0a95d6130a57a453d5e270dbd4a09e4790203674` in its package manifest and lockfile. Local, CI and deployment builders need read access to that repository. A token restricted to the Home repository cannot fetch a private sibling. Use an approved read-only deploy key or GitHub App credential with Git transport configured for pnpm's locked SSH URL. Do not embed credentials in the manifest, lockfile or Worker. Keep published AP package pins unchanged. The separate Vitest resolver uses the installed package link because pnpm's physical Git checkout directory includes a literal hash character.

## Individual enrollment at Faithnet

Self-service enrollment runs only on the Faithnet estate, chain 34348, at `https://a2a.faithnet.io`. Leave `NETWORK_HOST`, `NETWORK_DIRECTORY` and `NETWORK_PRIVATE_KEYS` unset. Defining any of the three selects the alternate operator-managed path. Home must proxy `/a2a` to that exact runtime and preserve the browser Origin and Authorization header. The official relying app is `saltexchange`. Check the broker issuer and keys, chain RPC, account signature validator, name service, delegation manager, time and value enforcers, interactions binding, internal marker, audit store and private vault. The enrollment path uses existing owner-specific Durable Objects.

1. Open Networking in Salt Exchange as a current member. Only a verified app session for the exact lowercase smart account can open this flow. The runtime verifies the member's current organization-issued workspace access or governance delegation and checks their primary personal name in both directions. An earlier friendship, a role label or a personal declaration of membership supplies none of this authority. The owner's protected object keeps the signed inputs needed for later membership checks. The bearer token is never stored.
2. HTTP 428, `network_storage_approval_required`, is the prompt for an eligible owner who lacks a mandate or vault grant. Open `/approve-networking?app=saltexchange` at Home. A verified owner session reads `/a2a/presence/network-consent?app=saltexchange`. In `personal` mode, an eligible owner without an active mandate receives a ten-minute challenge. Visiting this screen grants no permissions.
3. Select **Approve Salt Exchange networking**. Home checks the account, service endpoint, scope, validity window, delegate key and EIP-712 digest before asking the account to sign. POST uses the same Home session and trusted browser origin. The owner object accepts the original single-use challenge only, validating the signature against the stored digest. The shared definition is `apps/shared/src/network-mandate.ts`. The mandate lasts 30 days and releases no public credentials. A separate grant adds read and write for `vault:network.personal:saltexchange` to this person's interaction vault. Default scope sets and existing friendship access stay unchanged.
4. Return to Salt Exchange. The portal rechecks access on return. Select **Check access** if needed. Find people by their published names, public details or supported attestation labels, or enter an exact primary name. Review confirms whether the selected account is available for a Salt Exchange connection. The agent can send a neutral connection request. Both owners must agree to connect, and each controls disclosure. The personal agents exchange signed packets on this host only. External peer requests are disabled in this mode.
5. Use **Remove access** even if membership has lapsed. The owner object deletes the delegate key, membership witness, pending challenge and historical mandate bindings. Home then removes the additional vault scope. The network records in the owner's vault remain. A later enrollment cannot restore old permissions. Expiry followed by explicit renewal retains prior public mandates only for checking existing signed offers during their original validity. A key from an expired mandate cannot sign.

Every signing key is generated within its owner's object. The object stores the private component under the hosting provider's storage protections and accepts canonical AP Network messages from an authenticated internal operation only. This design trusts the runtime operator with authorized plaintext and delegated signing. The account's signing and recovery keys stay outside this service. A serving host can observe the messages it processes. Disable request payload capture and exclude private queries from analytics, crash reporting and replay.

## Discoverable profiles and private connections

In each role, **You → Account** reads the current member’s verified primary name through the personal agent’s `publicProfile` action. This read works before the optional Networking vault approval. It never looks up another person’s private fields. First and last name together populate the existing `displayName` predicate. The other editable fields are `description` and `siteUrl`.

The Salt Exchange browser passes only changed public values to `POST /connect/profile-proposal` with the owner’s application token. A 15-minute proposal binds the account, application and name. The signing tab checks the owner session, live name and previous values, then shows the changes before the owner signs. Saving only private fields creates no proposal. Salt Exchange can also propose a subset of work details that the owner selects for this save. Published values are public beyond Salt Exchange, and changes leave permanent transaction history.

### Personal publication defaults

The owner’s AP Home review makes the final field selection. The Home session calls `POST /harness/public-name-preferences` through the same-origin agent proxy. The private `person.preferences` record holds `saltExchangeNaming` with three booleans for `displayName`, `description` and `siteUrl`. The agent verifies the exact session owner and serializes updates with ordinary preference edits. The app receives no copy of the preferences. The record holds no proposed values or approval authority in this section.

When there are no saved defaults, the review preselects proposed updates. Clearing a public field always needs explicit selection. If the vault cannot be read, all choices start off and the person can review manually. **Save these choices as defaults** changes preferences separately from signing. Publication includes only checked changes in the submitted proposal. A partial approval leaves other fields unchanged. The portal reads the public name again and lets the user accept the observed values or recheck later.

**Networking → New connection** uses the agent’s authenticated `directory` action after vault approval. Queries stay in the POST body. The agent matches public text locally, excludes self and blocked accounts, and verifies forward and reverse names. The current pilot reads up to 192 public personal names, checks up to 20 people with attestation hints and returns up to eight matches. A direct handle lookup remains available. Selecting a person and sending a request each require the same eligible handle and account.

The discovery index and recent registry events supply references. The agent checks up to five per person against the pinned registry, including current validity. On chain 34348 the event scan starts no earlier than block 149504 and spans at most the latest 100,000 blocks. Supported results include recognized owner-published credential categories and endorsements for capabilities declared publicly by the person. Contact values, private documents and social edges stay out of results. Limited or failed checks produce a partial result. A public match alone grants no membership, relationship, authority or vault access.

## Optional operator-managed directory

This mode supports separately provisioned hosts and signed public credential choices. It uses the `managed` response mode. A partial configuration fails closed.

1. Confirm that the person is an active Salt Exchange member, identify their lowercase smart-account address and check their AP primary personal name. Forward and reverse resolution must agree. Use a test estate and synthetic accounts before enabling a pilot.
2. Generate an independent Ed25519 delegate key under the chosen host's control. Give the account holder the exact endpoint, public key, validity interval, optional public credential identifiers and permitted acts for review. Keep the account's own signing key out of the host.
3. Have the account approve the EIP-712 typed data returned by `mandateData(chainId, mandate)` in `apps/shared/src/network-mandate.ts`. The signed domain includes the chain and owner. The signed message binds the exact Salt Exchange audience and origin, permitted actions, owner address, service endpoint, delegate key, credential UIDs and validity window. Use the existing account approval boundary. The runtime checks the signature with Home's classified verifier on each new request. It cannot bootstrap an approval. The enrollment ceremony and membership synchronization are operator-managed for this pilot.
4. Include only verified, current members with approved endpoints in the directory. Distribute the same approved set to participating hosts. Keep the signing material for each local owner on that owner's designated host. An endpoint can serve several members. The directory contains no contacts or routes between people.
5. Open `/approve-networking?app=saltexchange` on the person's authorized Home. The owner selects **Approve Salt Exchange networking** to renew the interactions grant with read and write for `vault:network.personal:saltexchange`. Only a signed-in owner with a current signed network mandate can opt in. The link itself has no authority. The directory's read-only `/presence/network-consent?app=saltexchange` endpoint requires a Home session. The approval grants no friendship, and the ordinary grant, genesis and organization scope sets are unchanged. Choose **Remove access** on the same screen to issue a grant without this scope. The owner's data remains in their vault. A standard personal renewal can retain existing consent when the membership and mandate are still valid. The direct network operation checks this additional scope in the owner's Durable Object. The existing signed friendship scope `vault:profile.contact` remains separate.
6. Configure ingress to accept POST only, set rate and body limits, disable payload capture on both routes and exclude these calls from analytics, request replay and crash breadcrumbs. Verify the host has sufficient Worker subrequests for the intended pilot size. The runtime coalesces repeated name and signature checks within each request.

The provider can use its hosted delegate and process authorized plaintext. Treat the operating host as trusted. The directory mode uses a Worker secret holding separate delegate keys. A larger deployment should isolate key custody and lifecycle management per owner. Never give the runtime a person's account signing or recovery key.

### Directory mode bindings

Use the existing FaithNet estate with `ESTATE_ID=faithnet`, its configured chain, RPC, universal signature validator, AP name registry and resolver, broker issuer, relying client `saltexchange`, interactions binding, internal Worker marker and vault service. No endpoint or key can be supplied by a search result or a browser command.

| Binding | Expected value |
| --- | --- |
| `NETWORK_HOST` | The runtime's own approved HTTPS origin without a trailing slash, such as `https://a2a.faithnet.io`. |
| `NETWORK_DIRECTORY` | A JSON array of approved mandates. Protect it as private membership configuration. Each entry carries `owner`, `endpoint`, `keyId`, `publicKey`, `validFrom`, `expiresAt`, optional `publicClaims` and `signature`. Exactly one current mandate per owner. |
| `NETWORK_PRIVATE_KEYS` | A secret JSON object keyed by locally hosted lower-case account addresses. Values are unpadded base64url PKCS#8 Ed25519 delegate keys. Only a key matching the signed public key can be used. |
| `NETWORK_PUBLIC_CLAIMS` | Optional JSON array of reviewed public qualification rules with `issuer`, `schemaId`, `credentialType` and `label`. Keep empty until these issuers and schemas are reviewed. Exclude relationship, sensitive affiliation and private evidence schemas. |

Mandate endpoints are exact HTTPS URLs ending in `/network/peer`, with no query, fragment or credentials. Public keys are unpadded base64url raw Ed25519 public keys. Times are integer milliseconds since the Unix epoch. Signatures are hex. The public claim list holds up to eight lowercase 32-byte hex UIDs. The holder separately chooses which of these to share in a discoverable profile. On chain 34348 the runtime checks selected claims using the configured AP publication registry, including validity, subject, issuer, schema and revocation checks. A holder's selection alone cannot make a claim verified. Claims that require additional off-chain status checks must stay out of the allowlist until those checks are available.

## Browser and peer traffic

* The browser posts JSON to `/network` from `https://saltexchange.faithnet.town` with a verified Salt Exchange ID token in the Authorization bearer header, no cookies, and the authenticated person's lowercase address in `owner`. The body is the AP Network command. Use a stable `operationId` for retries of the same write. Responses are private and uncached. For an eligible owner missing an approval, HTTP 428 with `network_storage_approval_required` is the signal to offer the approval link. HTTP 403 and 503 are not permission prompts. Only the personal network POST is enabled for the Salt Exchange origin. Existing contact APIs stay outside this browser grant.
* In directory mode, peer POSTs to `/network/peer` carry only a recipient and a signed envelope. The peer route rejects browser origins, cookies and bearer tokens. Agents do their own membership, audience, signature and disclosure checks. Local handoffs use the same receiver under the recipient's own authority. Remote calls reject redirects. Private keys, raw vault records and session tokens never travel to peers.
* The host serializes revision checks and updates within the owner's object. An unavailable grant, malformed record or stale write fails closed. No peer request runs under the writer lock. In directory mode a host migration must transfer the owner's vault history and preserve their delegation key identity for earlier proof verification. Freeze the former writer and update the owner-signed endpoint and approved directory before switching traffic. The pilot supports one current key per person. A different key can leave prior evidence unavailable.
* To stop a disclosure, use the connection's privacy controls. Withdrawing the connection is a separate action. In directory mode, to revoke a mandate or remove a member, remove the entry from **every** participating host, revoke account approval where supported, and retire its delegated key. Changes take effect on the next authorization after configuration propagation. Previously disclosed information and observations cannot be erased remotely.

## Existing evidence and disclosure

The governor can verify older memberships directly when a personal link only contains an acceptance. It checks the active membership record, both signatures, exact grant scopes, dates and revocations. The owner keeps a short-lived digest reference. The governor must recheck the underlying evidence before the agent can rely on it.

A personal profile can set `includeExisting` to true. Both named members must opt in. The display adapter verifies reciprocal AP offers with their original signed scopes without exercising profile access. The agent omits blocked, withdrawn or conflicting pairs, limits work to three seconds, and reports partial coverage. These names are private to the two participants, outside discovery and private sharing. Omission never asserts the relationship ended.

Only a neutral Salt Exchange connection can authorize a social step in this pilot. Public relationships, institutional membership, grant authority, reviews and attestations keep their own evidence and lifecycle. A confirmed public edge can describe a relationship while activation is pending. The runtime reads the five-state contract enum and requires an exact credential digest for revocation. A pair-only membership preview rejects ambiguous generations.

## Checking a selected share audience

The Salt Exchange server can submit the signed-in owner's token to `POST /network` with the Salt Exchange origin and a JSON command containing `owner`, `action` set to `shareAccess`, and `targets`. Supply 1–100 distinct lowercase personal account addresses and omit the owner. The agent checks the requested direct relationships against both owners' current signed offers, names, memberships and grants. This action skips outbox delivery and does not send the application any relationship list, private labels, profile fields or indirect routes.

A successful response includes `owner`, `action`, `coverage` and `connections`. Each verified result contains only `agent` and `name`, in the order requested. A missing account has no authorization. Incomplete checks produce `partial` coverage. Require `complete` coverage and verify each required match before authorizing an operation on the entire audience. The caller must also check access to the shared content. Check again when opening the share.

## Diagnosing access

A confirmed membership can still require personal approval. The browser requests `/a2a/presence/network-consent?app=saltexchange`. Home's web rewrite may append one `host` set to `www.faithnet.me` or `faithnet.me`. The personal agent accepts either forwarding form for a single Salt Exchange app parameter. Unknown arguments, other hosts and repeated fields fail closed. The host parameter conveys no authority. The agent still checks the owner session and validates the origin on changes.

Google and YouVersion sign-in preserve the exact approval address for one return. If the page cannot confirm a change, **Check access again** requests the latest owner state before offering any further action. It never replays a signature or writes a grant. A partially completed setup can resume from the outstanding permission. Keep service response bodies, tokens and signing details out of displayed errors.

Only the owner's endpoint returns stage codes. Peer responses stay generic. The service excludes addresses, targets, route details and underlying error text from these diagnostics.

| HTTP | Code | Action |
| --- | --- | --- |
| 401 | `network_session_required` | Sign in again. |
| 403 | `network_origin_denied` or `network_account_mismatch` | Open the canonical Salt Exchange portal and check the selected account. |
| 403 | `network_membership_required` | Check the current Salt Exchange membership delegation. A role label alone cannot authorize access. |
| 403 | `network_name_required` | Check the primary personal name and both directions of resolution. |
| 403 | `network_authorization_failed` | Review the requested operation and current authority. |
| 428 | `network_storage_approval_required` in the error field | Show the owner's approval link. |
| 503 | `network_account_links_unavailable` | Retry the account link service. Invalid or incomplete responses cannot establish membership. |
| 503 | `network_authority_unavailable` | Check the authority verifier and chain availability. |
| 503 | `network_workspace_unavailable` | Check the workspace membership records and their availability. |
| 503 | `network_workspace_access_required` | A steward should check the organization's signed read access for membership and invitation records. The interactions grant may supply invitation reads, as can an older delivery grant. A denied read ends the check. |
| 503 | `network_membership_unavailable`, `network_name_unavailable`, `network_storage_unavailable` or `network_unavailable` | Retry when the service is available. A failed check cannot grant permission. |

## Invitations by email

An authenticated Salt Exchange account can use the registered app mailer to send a personal community invitation. The mailer allows only the exact Salt Exchange origin and community landing page. The temporary envelope contains the inviter's authenticated account, a proposed name, a hash of the normalized recipient email and an expiry. The mailer encrypts it with a random key in the email fragment. The server retains only the encrypted envelope indexed by a digest of that key for up to 14 days. Treat the mail transport and the invitation link as private.

Review requires a signed-in Salt recipient with a matching verified email. Reopening a link returns the same invitation while it is valid. It cannot add a member, grant a role, create a friendship or complete a connection. The recipient must complete any required workspace admission and network approvals. Salt checks the name against the inviter's exact account again before offering a connection. Both people decide. Existing relationships, blocks and withdrawals apply. Logging or a failed email delivery never counts as delivery.

## Verification

Run the focused tests after installing dependencies with a frozen lockfile.

```sh
pnpm --filter @ap-home/agent-runtime exec vitest run \
  test/network-existing.test.ts test/unit/engagement-trust.test.ts test/principal-facts-real-b2.test.ts test/audit-cr4-credential-revoke.test.ts \
  test/network-enrollment.test.ts test/network-membership.test.ts \
  test/personal-network.test.ts test/interactions-do-friend-request.test.ts \
  test/friend-access.test.ts test/friends.test.ts test/friend-offers.test.ts \
  test/friend-invitations.test.ts test/presence.test.ts test/audit-b6-m14.test.ts \
  test/audit-p3-6-grant-store.test.ts test/audit-int-grant-store-and-steward.test.ts
pnpm --filter @ap-home/home exec vitest run \
  server/connect/network-invite.test.ts server/connect/app-invite.test.ts src/lib/network-consent.test.ts src/lib/interactions-scopes.test.ts \
  src/lib/interactions-script.test.ts src/lib/credential-lifetimes.test.ts src/lib/grant-coverage.test.ts
```

The focused runs cover agent authorization, private email invitations and the Home grant flow. The self-service tests cover app admission, owner and origin checks, signature and challenge failures, grant gating, consent, two-hop discovery, revocation and explicit renewal. The two-host exercise uses synthetic accounts, signed mandates, the actual network runtime, mocked naming and registry responses, and a local transport. A separate test exercises the actual owner Durable Object with a mock vault. It checks the internal marker, grant scope, concurrent updates and denial of generic coordination reads. These checks do not verify live membership, vault access, DNS, production keys or deployment.


### Renew access

The approval screen distinguishes a signed storage permission from a usable vault session. If the permission is still valid but the session has lapsed, the owner sees **Renew vault access**. Signing in can also renew the session with the previously approved scope if the same owner still has valid membership and an active personal mandate. A removed permission never qualifies. An unusable session returns HTTP 428 before reading the record. Removing access drops the approved storage scope even if the session has expired.

### Worker and browser regression checks

The agent requests membership records and sends remote peer packets with manual redirect handling. The Worker rejects redirections before processing a response. This keeps bearer tokens and signed packets at the intended endpoint. The runtime test exercises both requests in workerd, where using the browser's error mode would fail before sending the request.

For the cross-portal check, install Playwright Chromium and the dependencies of both checkouts. From the Home root, run the following command with the absolute path of the Salt Exchange checkout.

```sh
SALT_EXCHANGE_ROOT=/path/to/saltexchange pnpm --filter @ap-home/agent-runtime exec vitest run test/network-salt-browser.test.ts
```

This opt-in check uses synthetic signed sessions, local browser contexts and simulated external dependencies. It exercises the actual agent handlers for an Organization representative and a Vetter through a service outage, recovery, permission checks, owner approval, reciprocal connection and membership revocation. It sends no external invitation.
