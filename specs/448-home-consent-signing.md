# Home consent signing

This Home implementation addresses Core spec 448 rule 11 and A1202-H-14.
The relying app can supply agreement fields. Only Home chooses the chain, registry and
typed consent hash. Reject a supplied digest, duplicate request keys and invalid requests
before asking for a credential. The page requires affirmative consent.

Freeze the parsed consent and its nested fields. Use this same snapshot for display,
credential selection, signing and the return parameters. The sign action must have no
digest argument. Refuse a changed URL or an expired request before credential selection,
before signing and before returning a signature. The last check can withhold a response
if the request expired during a credential prompt. It cannot undo a signature.

Show the status list and separate the six signed fields from issuer assertion metadata,
requesting app, expiry and any app description. The existing registry verifies only
party 1, party 2, agreement commitment, credential hash, chain and registry. Binding
additional fields through verification requires a coordinated registry and SDK change.
Home's issuer digest is informational. It cannot constrain a later on-chain submission.

Exercise the page's complete parse, sign and redirect logic with synthetic credentials,
including trusted deployment inputs, signed and unsigned field changes, timeouts and
the existing registry vectors. No live credential, RPC or transaction is required.
