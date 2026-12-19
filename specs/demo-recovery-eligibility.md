# Demo recovery and revocation

Apply spec 448 §D and the per-request rules in the [Home release spec](open-source-release.md)
to the demo persona's own account as well as its other accounts. A development roster names
the key to check. Before signing, issuing a session or accepting a marked bearer, require current
on-chain custody of the person and any separate account represented. Refuse a missing or
unreadable account. Keep the exact deployment and system-role gates.

Bind new demo sign-in ID tokens to the same public custodian address as the Home session.
Carry the address through session-token exchanges and the delegation's Home enrollment
binding. Recheck it when the client silently renews its token. Another roster key cannot renew
or validate the original token. For older demo ID tokens without an address, check current
roster eligibility and on-chain custody of their subject. Those tokens cannot prove which
key originally signed. Ordinary sign-in and the public roster's display metadata stay unchanged.

Exercise both person and organization access with local synthetic credentials. After retiring
the person's key, recheck existing sessions, app bearers, signing and fresh sign-in. Keep the
organization separately deployed and show that its remaining permissions grant no access
through the retired persona. Verify that a replacement can sign in and the prior key cannot.
