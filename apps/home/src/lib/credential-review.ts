// A private display for the holder. The app gets no presentation, activity, proof or sign-in data.
// The status readers in Home already verify the issuer and the current standing for this session.
import type { MembershipView } from '@ap-home/shared/estate-membership';
import type { JourneyView } from '@ap-home/shared/federated-home';
import type { EstateCredentialsRead } from '../home/estate-credentials-client';
import type { AccountEmailRead } from '../home/account-email-client';

export const titles = {
  member: 'Estate Member', email: 'Email Verified · Estate', accountEmail: 'Email Verified · Account',
  independentEmail: 'Email Verified · Federation', name: 'Name Registered', social: 'Social Connect',
};
export type Key = keyof typeof titles;
export const labels = {
  valid: 'Verified', none: 'Not held', pending: 'Pending', offered: 'Ready to save',
  expired: 'Expired', suspended: 'Suspended', revoked: 'Revoked', unknown: 'Could not check', off: 'Not offered', unavailable: 'Issuance unavailable',
};
export type Summary = { status: keyof typeof labels; method?: 'did:web' | 'did:pkh'; until?: number };
const off: Summary = { status: 'off' }, unknown: Summary = { status: 'unknown' };

export function reviewTarget(search: string, clients: readonly { client_id:string; name?:string; credentialReview?:boolean; redirect_uris:readonly string[] }[]) {
  const p = new URLSearchParams(search), uri = p.get('return'), state = p.get('state');
  const client = clients.find(c => c.client_id === p.get('from') && c.credentialReview === true);
  if (!client || !uri || !client.redirect_uris.includes(uri) || !state || !/^[0-9a-f-]{36}$/.test(state)) return null;
  const u = new URL(uri);
  return u.protocol === 'https:' ? { origin: u.origin, app: client.name || client.client_id, state } : null;
}

function current(method: Summary['method'], validUntil?: string): Summary {
  const until = Date.parse(validUntil ?? '');
  if (!method || !Number.isFinite(until)) return unknown;
  return until > Date.now() ? { status: 'valid', method, until } : { status: 'expired' };
}

function checked(view: MembershipView | import("@ap-home/shared/account-email").AccountEmailView | undefined, account = false): Summary {
  if (!view || typeof view.held !== 'boolean') return unknown;
  if (view.standing === 'valid') {
    if (!view.held || view.pending || !(Date.parse(view.validFrom ?? '') <= Date.now())) return unknown;
    const issuer = view.issuer ?? '';
    if (account) return /^did:pkh:eip155:[1-9]\d*:0x(?!0{40}$)[a-f0-9]{40}$/i.test(issuer) ? current('did:pkh', view.validUntil) : unknown;
    return /^did:web:[a-z0-9.-]+:a:0x(?!0{40}$)[a-f0-9]{40}$/i.test(issuer) ? current('did:web', view.validUntil) : unknown;
  }
  if (view.standing === 'suspended' || view.standing === 'revoked' || view.standing === 'expired') return {status:view.standing};
  if (view.standing || view.held) return unknown;
  return {status:view.pending ? 'pending' : 'none'};
}
export function summaries(estate: EstateCredentialsRead, account: AccountEmailRead, federated: JourneyView | 'disabled' | null): Record<Key, Summary> {
  const unavailable = estate.kind === 'off' ? off : unknown;
  const federation = (key: 'email' | 'name'): Summary => {
    if (federated === 'disabled') return off;
    if (!federated) return unknown;
    const status = federated[key];
    if (status === 'valid') {
      if (key === 'email' && !federated.emailIssuerDid?.startsWith('did:web:')) return unknown;
      // Both profiles are bound to did:web by the federated verifier.
      return current('did:web', key === 'email' ? federated.emailValidUntil : federated.nameValidUntil);
    }
    if (status === 'revoked' || status === 'suspended' || status === 'offered') return {status};
    if (status !== 'none' && status !== 'declined') return unknown;
    if (key === 'name' && (federated.enrolment?.state === 'pending' || federated.purchase?.state === 'pending')) return {status:'pending'};
    return {status:'none'};
  };
  const estateStatus = (key: 'member' | 'email'): Summary => {
    if (estate.kind !== 'ready') return unavailable;
    if (key === 'email' && !estate.emailOffered) return off;
    const result = checked(estate[key]);
    return result.status === 'none' && estate.issuanceUnavailable ? { status: 'unavailable' } : result;
  };
  return {
    member: estateStatus('member'), email: estateStatus('email'),
    accountEmail: account.kind === 'ready' ? checked(account.view, true) : account.kind === 'off' ? off : unknown,
    independentEmail: federation('email'), name: federation('name'),
    // No social VC profile is accredited in this release. A provider login is never evidence here.
    social: off,
  };
}
