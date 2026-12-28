import type { PersonalNetworkConsent } from '@ap-home/shared';
import {
  challengeLifetime,
  mandateData,
  mandateLifetime,
  ap3Network, faithnetNetwork,
  type NetworkMandate,
} from '@ap-home/shared/network-mandate';
import { hashTypedData, type Hex } from 'viem';
import { CHAIN_ID } from './chain';
import { ensureCsrfToken, csrfHeaders } from '../csrf';

interface Challenge {
  digest: Hex;
  endpoint: string;
  expiresAt: number;
  validUntil: number;
  mandate: Omit<NetworkMandate, 'signature'>;
}
export interface NetworkEnrollment extends PersonalNetworkConsent {
  eligible: boolean;
  enabled: boolean;
  storageApproved?: boolean;
  mandateActive: boolean;
  mode: 'personal' | 'managed';
  challenge?: Challenge;
}

// The owner may still have an approved scope when the short-lived vault
// session expires. Only enabled describes whether it can be used right now.
export function hasNetworkStorageApproval(status: NetworkEnrollment) {
  return status.enabled || (status.mode === 'personal' && status.storageApproved === true);
}

const endpoint = '/a2a/presence/network-consent?app=saltexchange';
// Show only fixed messages. An upstream body can contain private account or
// signing details, and an unknown exception is never suitable for display.
export class NetworkConsentError extends Error {}

function requireConsentResponse(res: Response, saving: boolean) {
  if (res.ok) return;
  if (res.status === 401)
    throw new NetworkConsentError('Your sign-in has expired. Sign in again with the same account you use for Salt Exchange.');
  if (res.status === 403)
    throw new NetworkConsentError(saving
      ? 'The agent declined the approval. Check access again to get a current request before signing.'
      : 'The agent declined the access check. Reopen Review access from your Salt Exchange account.');
  throw new NetworkConsentError(saving
    ? 'The approval service did not confirm the change. Check access again before retrying.'
    : 'The approval service is temporarily unavailable. Check access again in a moment.');
}
// The address, scope, key and duration are checked here before asking the
// account to sign. Never accept a digest or a signing destination from a link.
export function verifiedDigest(owner: string, challenge?: Challenge, now = Date.now()): Hex {
  const m = challenge?.mandate;
  if (
    m &&
    /^0x[a-f0-9]{40}$/.test(m.owner) &&
    m.owner === owner.toLowerCase() &&
    (CHAIN_ID === ap3Network.chainId || CHAIN_ID === faithnetNetwork.chainId) &&
    challenge.endpoint === (CHAIN_ID === ap3Network.chainId ? ap3Network.runtime : faithnetNetwork.runtime) + '/network/peer' &&
    m.endpoint === challenge.endpoint &&
    typeof m.keyId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(m.keyId) &&
    typeof m.publicKey === 'string' &&
    /^[A-Za-z0-9_-]{43}$/.test(m.publicKey) &&
    Array.isArray(m.publicClaims) &&
    !m.publicClaims.length &&
    Number.isSafeInteger(m.validFrom) &&
    m.validFrom <= now + 30000 &&
    challenge.expiresAt > now &&
    challenge.expiresAt === m.validFrom + challengeLifetime &&
    challenge.validUntil === m.expiresAt &&
    m.expiresAt === m.validFrom + mandateLifetime &&
    hashTypedData(mandateData(CHAIN_ID, m)) === challenge.digest
  )
    return challenge.digest;
  throw new NetworkConsentError('Expired or invalid network authorization. Check access again to get a fresh request.');
}

// Owner-only session. A URL can open the approval screen, never authorize a grant.
export async function networkEnrollment(owner: string, token: string): Promise<NetworkEnrollment> {
  const res = await fetch(endpoint, {
    headers: { authorization: 'Bearer ' + token },
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  });
  requireConsentResponse(res, false);
  const status = (await res.json()) as NetworkEnrollment & { ok?: boolean };
  if (
    status?.ok === true &&
    status.owner === owner.toLowerCase() &&
    status.app === 'saltexchange' &&
    typeof status.eligible === 'boolean' &&
    typeof status.enabled === 'boolean' &&
    typeof status.mandateActive === 'boolean' &&
    (status.mode === 'personal' || status.mode === 'managed')
  ) {
    if (status.challenge) verifiedDigest(owner, status.challenge);
    return status;
  }
  throw new NetworkConsentError('The approval record did not match this account. Reopen Review access with the account you use for Salt Exchange.');
}

export async function updateNetworkMandate(
  owner: string,
  token: string,
  status: NetworkEnrollment,
  sign?: (hash: Hex) => Promise<Hex>
) {
  if (status.mode !== 'personal' || status.owner !== owner.toLowerCase() || status.app !== 'saltexchange')
    throw Error('Invalid network authorization.');
  let payload;
  if (sign) {
    if (!status.eligible || status.mandateActive) throw Error('Check your membership.');
    const digest = verifiedDigest(owner, status.challenge);
    try {
      payload = { action: 'approve', owner: status.owner, digest, signature: await sign(digest) };
    } catch {
      throw new NetworkConsentError('The signature was not completed. Use the sign-in method that secures this account, then approve again.');
    }
  } else payload = { action: 'remove', owner: status.owner };
  await ensureCsrfToken();
  const res = await fetch(endpoint, {
    method: 'POST',
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...csrfHeaders() },
    body: JSON.stringify(payload),
  });
  requireConsentResponse(res, true);
  const result = await res.json();
  if (
    !result?.ok ||
    result.owner !== status.owner ||
    result.app !== status.app ||
    result.mandateActive !== Boolean(sign)
  )
    throw Error('Could not confirm network authorization.');
}

export async function personalNetworkScope(
  owner: string,
  token?: string,
  choice?: 'allow' | 'remove'
): Promise<PersonalNetworkConsent | undefined> {
  const approval = token ? await networkEnrollment(owner, token).catch(() => null) : null;
  if (choice && !approval) throw Error('Sign in as the owner to change storage access.');
  if (choice === 'remove') return;
  if (!approval?.eligible || !approval.mandateActive) {
    if (choice === 'allow') throw Error('Your personal network is not enabled for this account.');
    return;
  }
  if (choice === 'allow' || hasNetworkStorageApproval(approval)) return { app: approval.app, owner: approval.owner };
}
