# Production sponsorship for account deployment

Spec 448 §0 and §P, H-16. On a production estate, reserve sponsorship before
building a signed account deployment. Charge an independent counter before
relaying a deployment, including externally built operations. Reuse the declared
daily caps for both phases. One build plus one submit consumes one place in
each phase. A failed build or relay keeps its reservation to bound retries.

Use the estate's OPS database. Enforce the sign-up cap for the estate per UTC
day and ten sign-ups per trusted source address per UTC hour in one conditional
write. The edge must overwrite the connecting-IP header. Ignore proxy forwarding
headers. Authenticated deployment limits apply per verified custody credential
per UTC day, even when the credential represents multiple accounts.

Use a per-day pseudonym for each source or credential. Never log the original
identifier. Remove old counter rows on subsequent use. Refuse sponsorship when
the durable counter, verifying signer or necessary identity is unavailable.
Retain the established development sign-up policy. Require the operator to
check the on-chain paymaster, signer identity and priced gas budget before rollout.
