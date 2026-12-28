# Personal records before and after deployment

An enrolled agent can keep private text in Home with its original email, passkey or SIWE sign-in. The owner selects one of eight categories, profile, contact, note, task, memory, playbook, credential or setting. These are saved documents. No text executes, changes account settings, replaces a controller, grants access or establishes that a credential is valid. The existing display-name grant only discloses the text independently signed for that grant.

## Contract

* A same-origin private request requires the owner-bound cookie and the matching displayed agent header. Only a save may exceed 1 KiB of JSON. Cap the stream, including JSON escaping, at 200 KiB and the decoded UTF-8 body at 32 KiB. A title contains 1–160 characters without surrounding whitespace or controls. IDs are canonical lowercase UUID v4. Reject unknown fields, arbitrary paths, supplied owners and unknown kinds.
* Allow one live profile and one live settings document. Each other category permits up to 50 live entries. Return only ID, title and revision. Get returns one complete record. Save with revision zero creates a new record. Updates and removals require the last live revision. A successful save increments the revision by one. A conflicting change fails, a tombstone cannot be recreated, and a removal frees one live slot. The bound and revision are checked inside the write statement.
* The private gate checks a live session, the original enrollment, its owner and current undeployed state before using the vault. Check again before releasing results. The protected service derives the owner and stored resource. Only exact resources in this family can change. Grant and enrollment records remain immutable. Do not retry an ambiguous mutation.
* After deployment the ordinary Home broker can request archived records over its private binding. Require a freshly authenticated deployed custody-grade session for the same agent at the broker. The station checks the prior enrollment pin, owner and current deployed state before and after access. The archive accepts only list and get. No private cookie becomes a deployed session or gains broader access.

## Archive broker

Home accepts a same-origin HTTPS POST to `/connect/private-archive` without a query. Accept a JSON list or get request up to 1 KiB. Require the exact lowercase owner in `x-home-agent` and a bearer Home session from this issuer, for the Home audience. Ignore cookies. Verify the signed subject, expiry, sign-out, custody grade, on-chain assurance and non-demo origin. Check the current custodian or passkey behind this session in a fresh canonical block on the correct chain, alongside the deployed account and estate EntryPoint. A steward or a delegate cannot use this route. Call only the protected archive operation. Check the response against the exact request, reject stale sessions and never cache the response.

## Data model and retention

Use the existing content artifact binding `content.artifact.` to `https://agenticprimitives.dev/ns/fulfillment#Artifact`. The category is the artifact kind and its commitment covers the exact UTF-8 body. Vault records use `vault:content.artifact.private-home.<kind>.<uuid>` under the exact chain-qualified owner, distinct from ordinary address-only Library records. A stored credential document remains private user text, separate from issuer-verified evidence.

Use the [existing private vault binding](470-private-agent-storage.md), per-person AKCS key, required audit, high classification and D1 guarded revisions. Bind the resource, owner, kind, ID and revision to the encrypted document. No body or title in cleartext indexes, URLs, audit events or logs. A deletion tombstones the encrypted object under ordinary vault retention rules. Listing opens matching records only inside the vault and returns metadata. A failed key, audit, record or chain read cannot produce a partial or empty success.

Exercise independent accounts, all eight categories, malformed commands, wrong revisions, concurrent updates and quota races, withdrawal of access, tampering, expiry, and archive reads after deployment using synthetic data.
