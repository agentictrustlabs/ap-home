'use client';
// Full SSO sign-out (spec 264 / ADR-0032 follow-up). A relying app sends the member here
// (`/logout?return=<rp-url>`) when they disconnect: we END the impact home session — clear the
// cross-subdomain `ap_sso` cookie + this origin's stored session — and signal FedCM logged-out so it
// won't auto-recognize the member on the next connect, then bounce back to the relying app.
//
// A TOP-LEVEL navigation (not a hidden iframe) is deliberate: `navigator.login.setStatus` and the cookie
// clear must apply to the IdP origin itself, and Chrome restricts `setStatus` from cross-site iframes.
// Same reason relying apps are notified with a top-level GET: their session cookies/storage are
// first-party only, so a hidden iframe from this origin would not reach them. Front-channel logout
// is a navigation — the `fc` param walks the relying-app list (teardown above is idempotent).
import { useEffect, useState } from 'react';
import { clearSsoCookie, readSsoCookie } from '../../src/lib/sso-cookie';
import { endRecognition } from '../../src/lib/home-recognition';
import { setFedcmLoginStatus, SESSION_KEY, forgetActingAsReturn } from '../../src/context/session';
import { isAllowedRelyingOrigin } from '../../src/lib/oidc-clients';
import { HOME_ORIGIN } from '../../src/lib/domain';
import { frontChannelLogouts } from '../../src/lib/front-channel-logout';
import { signalPrivateChange } from '../../src/lib/private-sign-in';
import { disconnectWallet } from '../../src/lib/wallet';

export default function LogoutPage() {
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    async function finish() {
      // Read before it is removed: with no recognition cookie, this session is how the server knows whose apps to sign out.
      let leaving: string | undefined;
      try {
        leaving = (JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null') as { token?: string } | null)?.token;
      } catch {
        /* unreadable — the cookie may still say */
      }
      leaving ||= readSsoCookie()?.token;
      await endRecognition({ everywhere: true, token: leaving });
      // An account that is not deployed has its own session (spec 471), which the call above does not end. Left open, the next
      // person to sign in on this browser would be taken straight in as this one. Home clears it even when it answers with a
      // refusal, which is also its answer when there was none. Only an unreachable Home leaves it: then the page offers a retry.
      if (!new URL(window.location.href).searchParams.has('fc')) {
        const { closePrivateSession } = await import('../../src/home/private-sign-in');
        await closePrivateSession().then(signalPrivateChange, (e: unknown) => { if (e instanceof TypeError) throw e; });
      }
      if (!active) return;
      try {
        localStorage.removeItem(SESSION_KEY); // this origin's persisted session
      } catch {
        /* storage blocked — fine */
      }
      forgetActingAsReturn(); // the acting-as stash is the ended connection's, not the next person's
      clearSsoCookie(); // end the cross-subdomain `.impact-agent.me` SSO session
      // The HttpOnly recognition cookie, which only the server can end, and every app's silent renewal (spec 445 §16).
      setFedcmLoginStatus('logged-out'); // FedCM: don't auto-recognize / show the chooser next time
      // This page tears the session down directly (not via session.signOut), so also drop the dApp
      // from MetaMask's "Connected sites" here (EIP-2255). Best-effort + silent; no-op for non-wallet.
      void disconnectWallet();

      // ── ONE ORIGIN FOR THE WHOLE CHAIN ───────────────────────────────────────────────────────────
      // This Home answers on more than one host (apex and www, no redirect between them), and every
      // relying app allowlists exactly ONE of them as the return it will bounce back to. So the chain has
      // to run on that one. Teardown above already ran for THIS origin — its localStorage is per-origin —
      // and the SSO cookie is cross-subdomain, so hopping now loses nothing and is idempotent on arrival.
      //
      // Without this, signing out from the apex sent field-web a return it refuses, and field-web did the
      // only safe thing it could: dropped the person on its own root. Signed out, on an app they were not
      // using, with no way back.
      if (HOME_ORIGIN && window.location.origin !== HOME_ORIGIN) {
        const hop = new URL('/logout', HOME_ORIGIN);
        for (const [k, v] of new URL(window.location.href).searchParams) hop.searchParams.set(k, v);
        window.location.replace(hop.toString());
        return;
      }

      // Anti open-redirect: registered relying-app origin, or this Home origin, otherwise the apex.
      const params = new URL(window.location.href).searchParams;
      let dest = `${window.location.origin}/`;
      try {
        const ret = params.get('return');
        if (ret) {
          const u = new URL(ret, window.location.origin);
          if (u.origin === window.location.origin || isAllowedRelyingOrigin(ret)) dest = u.toString();
        }
      } catch {
        /* malformed return — stay on this Home */
      }

      // Relying apps' /sso-logout return-allowlists trust only themselves and this Home — a foreign
      // relying-app origin would strand the person. So every notify bounces back HERE (`fc` names
      // the next index; teardown above is idempotent), and this Home forwards along the list, then
      // finally to the original return.
      const rps = frontChannelLogouts(window.location.origin);
      const index = Number(params.get('fc'));
      const idx = Number.isSafeInteger(index) && index >= 0 ? index : 0;
      for (let i = idx; i < rps.length; i++) {
        const notify = rps[i]!;
        // LOCAL stacks: a dev port may simply not be running, and a top-level navigation to a
        // dead origin strands the person on a browser error page — AFTER the teardown above
        // already finished, so the "error" is pure UX damage. Probe reachability first (no-cors —
        // any response, even opaque, proves something is listening) and skip the notify when
        // nothing answers. Production (https) navigates unconditionally, as before.
        let reachable = true;
        if (window.location.protocol !== 'https:') {
          const ctl = new AbortController();
          const t = window.setTimeout(() => ctl.abort(), 1200);
          reachable = await fetch(new URL(notify).origin + '/', { mode: 'no-cors', signal: ctl.signal })
            .then(() => true)
            .catch(() => false);
          window.clearTimeout(t);
        }
        if (!reachable) continue;
        const back = new URL('/logout', window.location.origin);
        back.searchParams.set('fc', String(i + 1));
        const ret = params.get('return');
        if (ret) back.searchParams.set('return', ret);
        const next = new URL(notify);
        next.searchParams.set('return', back.toString());
        window.location.replace(next.toString());
        return;
      }
      window.location.replace(dest);
    }
    void finish().catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, []);

  return (
    <div className="onboarding-screen">
      <div className="onboarding-card">
        <div className="onboarding-busy">
          {error ? <><p role="alert">FaithNet could not finish signing you out.</p><button className="btn" onClick={() => location.reload()}>Retry sign-out</button></> : <>
            <span className="spinner spinner-lg" role="status" aria-label="Signing out" />
            <p className="onboarding-busy-msg">Signing you out…</p>
          </>}
        </div>
      </div>
    </div>
  );
}
