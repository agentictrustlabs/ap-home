# Spec 470 · One Home interface

Use the person Home that preceded the private-session pilot for every person. This supersedes the limited menu and personal dashboard in the pilot. Preserve the sign-in options configured for the estate, including social sign-in. Explicit account setup and custody changes still require deliberate action.

* The session selects authentication and available operations. Reuse the original Today layout, workspace header, person menu, sidebar, mobile navigation, pane order, page titles, labels and routes. Preserve sign-out everywhere.
* Keep unsupported sections and actions visible in their original positions. Use gray text and icons, disabled semantics and a reason. They must not navigate, trigger prefetch, read unrelated data or start enrollment. Guard direct links independently. Keep pages with partial support open and label unavailable actions inside them. Do not invent counts or connected identities.
* Preserve the existing profile permission and canonical person A2A storage, personal data, credential copies and display-name grant. Keep session-specific operations isolated behind the page and service boundaries. Never infer delegated authority from a session or a signature alone.
* Verify original labels and ordering on desktop and mobile, refusal of disabled navigation and deep links, profile, personal records, grants, sign-out and sign-in choices. A missing provider, failed login or unavailable session must never silently deploy an account or switch identities.

## Google sign-in on AP1

Use the existing Google OAuth client only after its registered Home callback and server configuration match the estate. A missing setting leaves the Google button disabled and email available. The public browser may receive a readiness boolean. Keep credentials, session secrets, authorization codes and Google subject identifiers out of its response.

For the direct first-party Home button, mark the existing Google start request with `home=personal-v1`. Require a one-time state bound to this browser, standard PKCE and ID token verification, exact first-party audience, redirect and issuer. Never use an email match to select a Google agent. Resolve the same Google issuer, stable subject and custody rotation used by ordinary Home. Existing deployed agents continue through normal authentication. An undeployed agent needs a confirmed canonical account and rotation zero to open a reserved session. Unknown, conflicting, untrusted or incomplete state stops login. There is no fallback to provisioning.

Use the Google custodian for ERC-6492 account proof and automatic, session-scoped access to the owner’s profile. Keep private subject material only in the protected enrollment. Accept no browser-supplied subject or arbitrary signing payload. Account deployment and display-name grant issuance are unavailable for this new method until supported by their own consent flows. The Google login creates no link, email credential, connected application or partner approval.

## MetaMask and other injected wallets

AP1 offers a wallet alongside email in the original Home sign-in screen. The user selects an EOA in the browser and signs the estate's single-use Sign-In with Ethereum (SIWE) message. The wallet may ask to add or select the estate network. A cancellation ends the attempt. Request no transaction, delegation, deployment signature or custody change during sign-in.

Use the EOA as a custodian. For an undeployed account the existing first-party challenge, factory derivation and ERC-6492 verification must open the same Home on each visit. An existing deployed agent continues through the normal custody check. Refuse a bootstrap fallback on this estate. A different sign-in method can identify a separate agent. Never merge accounts on the basis of an email address or browser state.

Test the browser with an ephemeral EOA, including a second sign-in, cancellation, message domain and chain, no transaction, unchanged account code and the ordinary Home navigation. Leave other estates' sign-in choices unchanged.
