# Fresh custody for passkey sessions

Home can retire a passkey while an earlier broker session is still within its lifetime.
The runtime must confirm the session's current authority before admitting a Home request.
After signature, audience, issuer and existing continuity checks, match the signed account's
chain to the configured estate and RPC chain. Require a fresh affirmative
`hasPasskey(credentialIdDigest)` from that account on every use. Reject malformed subjects,
malformed digests, missing configuration, unreadable state and retirement. Keep all existing
grade, demo and authorization checks for the requested act.

Use signed local fixtures for valid and retired passkeys, a different person, a different
digest, a different chain and a failed read. Existing route tests should model only the
specific account credentials required by the scenario.
