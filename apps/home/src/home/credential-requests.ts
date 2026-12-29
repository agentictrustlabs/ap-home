// The browser's side of a credential request (Ring 0 spec 467; the runtime's POST /session/credential-requests).
// What the person signs is worked out HERE from what she is shown: the verifier, this request and these documents. A
// digest from the server is never signed.
import { clientKeyBindingDigest, type ClientKeyBindingV1 } from '@agenticprimitives/agent-profile';
import { readCustodyEpoch } from '@agenticprimitives/agent-account';
import { hashDelegation, type Delegation } from '@agenticprimitives/delegation';
import { holderKeyThumbprint } from '@agenticprimitives/verifiable-credentials';
import { credentialSetOf, didWebHost, requestDigestOf, type AskedCredential } from '@ap-federation/credential-request';
import { PRESENTATION_APPROVAL_SECONDS, presentationApproval } from '@ap-home/shared/presentation-approval';
import type { Address, Hex } from '@agenticprimitives/types';
import { createPublicClient, http } from 'viem';
import { ensureCsrfToken, resetCsrf } from '../csrf';
import { CHAIN, CHAIN_ID, CONTRACTS } from '../lib/chain';
import { toWire } from '../lib/delegation';

type P256PublicJwk = Parameters<typeof holderKeyThumbprint>[0];
export interface CredentialAsk {
  id: string; host: string;
  request: { clientId: string; asked: AskedCredential[]; nonce: string; responseUri: string; expiresAt: number };
  credentials: Record<string, string>; missing: string[];
}
export interface CredentialAsks { actor: Address; publicKeyJwk: P256PublicJwk; requests: CredentialAsk[] }
export interface ShownCredential { typeId: string; title: string; detail: string | null; expires: string | null; held: boolean }

const TITLES: Record<string, string> = { 'urn:ap:EstateMembership': 'Estate Member', 'urn:ap:EstateEmailVerified': 'Email Verified', 'urn:ap:EstateNameRegistered': 'Name Registered' };
const day = new Intl.DateTimeFormat('en', { dateStyle: 'long', timeZone: 'UTC' });
/** What each credential asked for says, read from the person's own copy. */
export function shownCredentials(ask: CredentialAsk): ShownCredential[] {
  return ask.request.asked.map(({ id, typeId }) => {
    const title = TITLES[typeId] ?? (/\/NameRegistered\/\d+$/.test(typeId) ? 'Name Registered' : typeId);
    const jwt = ask.credentials[id];
    if (!jwt) return { typeId, title, detail: null, expires: null, held: false };
    const c = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(jwt.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/')), (x) => x.charCodeAt(0)))) as
      { credentialSubject?: { name?: unknown }; validUntil?: string; exp?: number };
    const until = c.validUntil ? Date.parse(c.validUntil) : (c.exp ?? NaN) * 1000, name = c.credentialSubject?.name;
    return { typeId, title, detail: typeof name === 'string' ? name : null, expires: Number.isFinite(until) ? day.format(until) : null, held: true };
  });
}
/** The address to show: the one the request's own signer is named by, and only when its answer goes there too. */
export function verifierHost(ask: CredentialAsk): string | null {
  const did = /^decentralized_identifier:(did:web:.+)$/.exec(ask.request.clientId)?.[1], host = did ? didWebHost(did) : null;
  try { const to = new URL(ask.request.responseUri); return host && host === ask.host && to.protocol === 'https:' && to.host === host ? host : null; } catch { return null; }
}

async function call(token: string, body: object, retry = true): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await fetch('/a2a/session/credential-requests', { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'X-CSRF-Token': await ensureCsrfToken() }, body: JSON.stringify(body) });
  const out = await r.json().catch(() => ({})) as Record<string, unknown>;
  if (r.status === 403 && out.error === 'csrf invalid' && retry) { resetCsrf(); return call(token, body, false); }
  return { status: r.status, body: out };
}
/** What is waiting. `off`: this estate's agents take no such requests. Null: it could not be read. */
export async function readCredentialAsks(token: string): Promise<CredentialAsks | 'off' | null> {
  const r = await call(token, { action: 'list' });
  return r.status === 404 ? 'off' : r.status === 200 && Array.isArray(r.body.requests) ? r.body as unknown as CredentialAsks : null;
}
export const declineCredentialAsk = async (token: string, id: string): Promise<boolean> => (await call(token, { action: 'decline', id })).status === 200;

/** The two things her agent signs: that this key may present for it, and this one showing. */
export async function approvalDocuments(i: { owner: Address; asks: Pick<CredentialAsks, 'actor' | 'publicKeyJwk'>; ask: CredentialAsk; home: string; epoch: number; now: number; salt: bigint }) {
  const { request } = i.ask, owner = i.owner.toLowerCase() as Address;
  const binding: ClientKeyBindingV1 = { canonicalAgentId: `eip155:${CHAIN_ID}:${owner}`, scope: 'holder', clientId: i.home, jwkThumbprint: holderKeyThumbprint(i.asks.publicKeyJwk), alg: 'ES256',
    custodyEpoch: i.epoch, notBefore: i.now - 30, notAfter: i.now + PRESENTATION_APPROVAL_SECONDS };
  const approval: Delegation = { ...presentationApproval({ holder: owner, actor: i.asks.actor, now: i.now, salt: i.salt,
    enforcers: { digestBinding: CONTRACTS.digestBindingEnforcer, allowedMethods: CONTRACTS.allowedMethodsEnforcer, allowedTargets: CONTRACTS.allowedTargetsEnforcer, timestamp: CONTRACTS.timestampEnforcer, value: CONTRACTS.valueEnforcer },
    terms: { audience: request.clientId, requestDigest: await requestDigestOf(request), credentialSet: await credentialSetOf(i.ask.credentials), count: request.asked.length } }), signature: '0x' };
  return { binding, bindingDigest: clientKeyBindingDigest(binding, CHAIN_ID, owner), approval, approvalDigest: hashDelegation(approval, CHAIN_ID, CONTRACTS.delegationManager) };
}
export async function approveCredentialAsk(token: string, owner: Address, asks: CredentialAsks, ask: CredentialAsk, sign: (digest: Hex) => Promise<Hex>): Promise<'presented' | 'not_accepted' | 'gone' | 'failed'> {
  if (ask.missing.length || !verifierHost(ask)) return 'failed';
  const epoch = Number(await readCustodyEpoch(createPublicClient({ chain: CHAIN, transport: http('/a2a/rpc') }), owner));
  const salt = BigInt('0x' + [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''));
  const d = await approvalDocuments({ owner, asks, ask, home: window.location.origin, epoch, now: Math.floor(Date.now() / 1000), salt });
  // One after the other: a passkey can show only one prompt at a time.
  const statement = { binding: d.binding, chainId: CHAIN_ID, verifyingContract: owner.toLowerCase(), signature: await sign(d.bindingDigest) };
  const approval = toWire({ ...d.approval, signature: await sign(d.approvalDigest) });
  const r = await call(token, { action: 'approve', id: ask.id, approval, statement });
  return r.status === 200 && (r.body.outcome === 'presented' || r.body.outcome === 'not_accepted') ? r.body.outcome : r.status === 404 ? 'gone' : 'failed';
}
