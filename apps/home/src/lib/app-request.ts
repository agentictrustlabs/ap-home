// AN APP'S ONE REQUEST — a window an app opened for one friend act (`/friends?add|remove=…&from=<app>&name=…`). The
// Home shows only that act; if the person must sign in first, the sign-in says what it is for and brings them back
// here afterwards (Google returns to `/`, so the request is remembered across that trip).
import { whitelabel } from '../whitelabel/config';
import { approveNameRequest, namingAppRequest } from './naming-return';
import { approveProfileRequest } from './profile-return';

export interface AppRequest {
  /** A friend act, a profile change the app proposed (`/profile-update?p=…&from=<app>`), or the inviter's half of an
   *  email invitation the app just sent (`/friend-invitation?t=…&from=<app>`). */
  act: 'add' | 'remove' | 'profile' | 'invitation' | 'membership' | 'household' | 'steward' | 'wallet-record' | 'networking' | 'credential-review' | 'naming';
  /** How the app named the friend, when it did. */
  name: string | null;
  from: string;
}

const RETURN_KEY = 'ap-app-request-return';
const NETWORK_APPROVAL_PATH = '/approve-networking?app=saltexchange';
const networkEnabled = whitelabel.relyingApps.some((a) => a.client_id === 'saltexchange');
/** The registered apps that may ask at /wallet-record (their `walletRecordConfig`). */
const walletRequesters = whitelabel.relyingApps.filter((a) => a.walletRecordConfig).map((a) => a.client_id);

export function appRequestOf(loc: Pick<Location, 'pathname' | 'search'> = window.location): AppRequest | null {
  if (networkEnabled && loc.pathname === '/approve-networking' && loc.search === '?app=saltexchange') {
    return { act: 'networking', name: null, from: 'saltexchange' };
  }
  // Sent by a registered app to choose a public name, with a way back (`/naming?app=&return=&suggest=`).
  if (loc.pathname === '/naming') { const asked = namingAppRequest(loc.search, whitelabel.relyingApps); return asked ? { act: 'naming', name: null, from: asked.clientId } : null; }
  // The same act with the name already chosen in the app: one OK (`/approve-name?app=&return=&name=`).
  if (loc.pathname === '/approve-name') { const asked = approveNameRequest(loc.search, whitelabel.relyingApps); return asked ? { act: 'naming', name: asked.label, from: asked.clientId } : null; }
  // A profile change the person typed in the app: one OK (`/approve-profile?app=&return=&name=`).
  if (loc.pathname === '/approve-profile') { const asked = approveProfileRequest(loc.search, whitelabel.relyingApps); return asked ? { act: 'profile', name: null, from: asked.clientId } : null; }
  const q = new URLSearchParams(loc.search);
  const from = q.get('from');
  if (loc.pathname === '/credential-review' && from && whitelabel.relyingApps.some(c => c.client_id === from && c.credentialReview))
    return { act: 'credential-review', name: null, from };
  if (loc.pathname === '/wallet-record' && from && (from === 'myorgwallet' || walletRequesters.includes(from))) return { act: 'wallet-record', name: null, from };
  if (loc.pathname === '/organization-invitation') return from && q.get('org') ? { act: 'membership', name: null, from } : null;
  if (loc.pathname === '/household-steward-invitation') return from && q.get('household') ? { act: 'steward', name: q.get('name')?.trim() || null, from } : null;
  if (loc.pathname === '/household-setup') return from && q.get('attempt') ? { act: 'household', name: q.get('name')?.trim() || null, from } : null;
  if (loc.pathname === '/profile-update') return from && q.get('p') ? { act: 'profile', name: null, from } : null;
  if (loc.pathname === '/friend-invitation') return from && q.get('t') ? { act: 'invitation', name: null, from } : null;
  const act = q.get('add') ? 'add' : q.get('remove') ? 'remove' : null;
  if ((loc.pathname !== '/friends' && loc.pathname !== '/contacts') || !from || !act) return null;
  return { act, name: q.get('name')?.trim() || null, from };
}

/** Before leaving for a sign-in that comes back to `/`: remember where the request was. */
export function rememberAppRequest(): void {
  try {
    const request = appRequestOf();
    if (request) sessionStorage.setItem(RETURN_KEY, window.location.pathname + window.location.search + (request.act === 'wallet-record' ? window.location.hash : ''));
  } catch { /* storage blocked: the person reopens it from the app */ }
}

/** Once signed in: the request to go back to, once. */
export function takeAppRequestReturn(): string | null {
  try {
    const to = sessionStorage.getItem(RETURN_KEY);
    sessionStorage.removeItem(RETURN_KEY);
    if (networkEnabled && to === NETWORK_APPROVAL_PATH) return to;
    return to && (to.startsWith('/credential-review?') || to.startsWith('/wallet-record?') || to.startsWith('/friends?') || to.startsWith('/contacts?') || to.startsWith('/profile-update?') || to.startsWith('/friend-invitation?') || to.startsWith('/organization-invitation?') || to.startsWith('/household-setup?') || to.startsWith('/household-steward-invitation?') || to.startsWith('/naming?') || to.startsWith('/approve-name?') || to.startsWith('/approve-profile?')) ? to : null;
  } catch {
    return null;
  }
}
