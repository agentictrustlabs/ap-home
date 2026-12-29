# One private read of a display name

On the [private sign-in page](470-private-sign-in.md), an email agent can let one other enrolled, undeployed agent read its private display name once within 15 minutes. An active grant to that recipient must expire, be used or be withdrawn before a new one is offered. The receiving agent may sign in by email, passkey or SIWE. No other profile field, credential, vault grant or custody operation is included.

1. The owner enters the recipient’s agent address. Review the exact recipient, the field, one-use limit, lifetime and the disclosure of initialization details and proof of control to the private service. Require an explicit approval before requesting a signature.
2. Show the returned grant ID, owner address, recipient and expiration. Share the owner address and grant ID through an existing private conversation. Keep the private sign-in link free of identifiers. Never write grant details to browser storage, the URL, telemetry or a public directory.
3. A recipient pastes the owner address and grant ID. An explicit read uses the grant. A failed, missing or expired authorization yields no display name. Offer a way to clear the result.
4. An owner can refresh the active list and withdraw a listed grant, or paste the private ID to withdraw when the list cannot be loaded. Do not mark a failed withdrawal successful. Disclose no backend error details. The service enforces expiry, entitlement and single use.

Use same-origin POST with the dedicated cookie, private sign-in header and the agent address actually shown to the person. The broker rejects a different session agent, including when a different tab signed in as someone else. A lost response must never trigger an automatic grant or read retry.
