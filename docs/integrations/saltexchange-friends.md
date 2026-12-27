# Salt Exchange and Home friendships

The signed-in person keeps one set of friendships across portals. Home still owns the two signed offers and all approval screens. A Salt Exchange role, organization affiliation, email delivery or pending request grants no friendship.

## Host configuration

Deploy the FaithNet agent runtime and Home UI together before enabling private shares in Salt Exchange. Use the existing FaithNet estate with `ESTATE_ID=faithnet`, its `PRESENCE` binding, broker issuer and JWKS, and Home session audience. The Home build uses `NEXT_PUBLIC_CONNECT_DOMAIN=faithnet.me`. Keep the existing `saltexchange` client registration and redirect URIs. Its Home API list now includes `friend-invite` with `isolated_friend_invites: true`. The email integration requires the existing `AUTH_CODES` binding and configured delivery provider. In local logging mode, the route reports `delivery: "logged"`.

The Salt Exchange A2A service uses its configured Home origin and a verified Salt Exchange ID token with the `saltexchange` audience. The Home host must forward `/a2a/presence/*` and `/a2a/discovery/*` to this estate’s runtime. No new signing key, binding, client scope, migration, or automatic grant is needed.

## What a person can do

* Search the estate’s public personal names. Open `/friends?add=<agent>&from=saltexchange` to request or accept. Open `/friends?remove=<agent>&from=saltexchange` to withdraw a sent request, remove a friend or clear an ended relationship. Home asks for the person's approval. Reload the list after returning.
* Open `/friends?app=saltexchange` and optionally choose **Show requests for one hour**. Home can stop displaying requests to the app at any time via the same page. Only the verified Home session can open or close this window through `/a2a/presence/friend-requests?app=saltexchange`. A GET reads the current expiry. A POST takes an explicit boolean `allow`. The person’s presence object stores only the expiry for this app. Removal and expiry take effect on the next read.
* Send, resend and cancel an email invitation at `/connect/friend-invite/email`. Salt Exchange sees only invitations made through Salt Exchange. Home can still manage every invitation of the signed-in person. Invitations land at Home where the recipient confirms the invited address. The inviter can approve their half at `/friend-invitation?t=<token>&from=saltexchange`. Treat the token as private.

## Reads and fallback

* `GET /a2a/presence/friends?view=relationships` returns `person`, `view` and Home’s display list of mutual friends. Until the person opts in it says `requestsAtHome: true`. During the window it also includes `requests`, `requested` and `ended`. The response omits live presence and recent activity.
* `GET /a2a/presence/friends?view=mutual` checks current reciprocal offers and returns just the confirmed people’s agent addresses and available names. A legacy-only record, cached mutual mark, inbox notice, or inaccessible offer cannot authorize a share. The existing Home read budget limits remote checks to 100 per call. People beyond the limit are omitted.
* Validate the response view and signed-in person before authorizing each private send or read. An older runtime may return its normal presence response. The app may display its friends and link to Home for requests. Private sharing must wait until a current mutual response is available.
* Home returns no friendship grant to the app. A failed load must be recoverable without resending an email or presuming a signature.

## Local checks

```sh
pnpm --filter @ap-home/agent-runtime exec vitest run test/friend-access.test.ts test/friends.test.ts test/presence.test.ts
pnpm --filter @ap-home/home exec vitest run server/connect/friend-invite-salt.test.ts server/connect/friend-invite.test.ts src/whitelabel/saltexchange.test.ts
```

## Personal treasury during Salt Exchange testing

On Faithchain (34348), the Salt Exchange sign-in can offer an empty personal treasury 200,000 units of the six-decimal test token MockUSDC. This step can be skipped. Home rechecks the connected chain, the current balance and the simulated open mint before asking the person to sign. No spend mandate is issued. These tokens have no cash value. An account with any existing test balance is left alone. If the balance returns to zero a later sign-in can offer the test funds again.

The Salt Exchange ID token authorizes `GET /connect/related-orgs?view=verified-treasuries` with a bearer header. Its response contains `person`, `chainId` and `treasuries` rows with `treasury`, `parent` and `kind`. Each treasury must have a current signed stewardship wire to its exact parent. A person must also have current stewardship of an organization parent. Legacy agents with no declared type still require the same signed authority. Conflicting types, member links, retired links and ambiguous account selections are excluded. Consumers must compare the person to the authenticated caller and parent to the intended recipient. This view supplies no private signing material and cannot authorize a payment.
