import { partnerReviewRequest, googleSubjectHint } from '../../lib/partner-review';
import { readLocalHomeSession } from '../../lib/home-session';
import { readSsoCookie } from '../../lib/sso-cookie';

/** Capture only the routing hint while Home is checking its stored credentials. An
 * expired bearer is never sent anywhere or used to authorize this sign-in. */
export function reviewProviderHint() {
  const review = partnerReviewRequest(window.location.search);
  if (!review) return;
  let otherCredential = false;
  for (const saved of [readLocalHomeSession(), readSsoCookie()]) {
    const hint = googleSubjectHint(saved?.token, review.member);
    if (hint) return hint;
    if (hint === null) otherCredential = true;
  }
  return otherCredential ? null : undefined;
}

export async function resumePartnerReview(hint?: string | null): Promise<boolean> {
  try {
    const search = window.location.search;
    const review = partnerReviewRequest(search);
    // Only the portal's top-level Review action initiates this provider round trip.
    if (!review || hint === null || window.top !== window.self || !document.referrer ||
        new URL(document.referrer).origin !== review.portalOrigin) return false;
    const key = 'ap_google_org_review';
    if (sessionStorage.getItem(key) === review.state) return false;
    sessionStorage.setItem(key, review.state);
    const response = await fetch('/oidc/google/start', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ search, hint }),
      cache: 'no-store', redirect: 'error',
    });
    if (!response.ok || location.search !== search) return false;
    const { url } = await response.json();
    if (typeof url !== 'string' || new URL(url).origin !== 'https://accounts.google.com') return false;
    window.location.assign(url);
    return true;
  } catch { return false; }
}
