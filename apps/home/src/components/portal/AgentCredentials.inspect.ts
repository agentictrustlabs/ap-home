// Private copies only. A document cannot supply its own trust pins. Do not
// fetch DID documents, contexts, callbacks or status URLs during inspection.
import {
  accountDigest, accountObjectFault, accountSignatureKind, accountVerificationMethod, formatDidPkhEip155,
  parseDidPkhEip155, type AccountRequestBody,
} from '@agenticprimitives/verifiable-credentials/account';
import { parseVcJwtKid, VC_CONTEXT_V2 } from '@agenticprimitives/verifiable-credentials';
import { privateBodyBytes } from '@ap-home/shared/private-agent';
import type { Hex } from 'viem';

type Document = Record<string, unknown>;
const digest = /^0x(?!0{64}$)[0-9a-f]{64}$/;
const urn = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('unsupported_private_document');
}
function object(value: unknown): Document {
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value as Document;
}
function text(value: unknown) {
  check(typeof value === 'string' && value.trim() && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value));
  return value;
}
function exact(value: Document, fields: string[]) {
  check(fields.length === Object.keys(value).length && fields.every(k => Object.hasOwn(value, k)));
}
function size(body: string) {
  check(body.length <= privateBodyBytes && new TextEncoder().encode(body).length <= privateBodyBytes && !/\p{Cs}/u.test(body));
}
function json(src: string): Document {
  // JSON.parse handles syntax. Reject duplicate names (even escaped ones)
  // before treating its last-member result as a single document.
  const parsed = object(JSON.parse(src));
  const scopes: Set<string>[] = [];
  for (const [token] of src.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}\[\]]/g)) {
    if (token === '{' || token === '[') {
      check(scopes.length < 32);
      scopes.push(new Set());
    } else if (token === '}' || token === ']') scopes.pop();
    else if (token.endsWith(':')) {
      const key = text(JSON.parse(token.slice(0, -1)));
      const keys = scopes.at(-1)!;
      check(!keys.has(key) && key !== '__proto__');
      keys.add(key);
    }
  }
  return parsed;
}
function decode(part: string) {
  check(/^[a-zA-Z0-9_-]+$/.test(part));
  const binary = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
  check(btoa(binary).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_') === part);
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}
function webCredential(jwt: string) {
  const parts = jwt.split('.');
  check(parts.length === 3 && decode(parts[2]!).length === 64);
  const read = (part: string) => json(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(decode(part)));
  const header = read(parts[0]!);
  exact(header, ['alg', 'typ', 'kid']);
  const key = parseVcJwtKid(text(header.kid));
  check(header.alg === 'ES256' && header.typ === 'vc+jwt' && key);
  const vc = read(parts[1]!);
  const issuer = typeof vc.issuer === 'string' ? vc.issuer : object(vc.issuer).id;
  check(issuer === key.issuerDid && !('proof' in vc) && !('vc' in vc) && !('vp' in vc));
  check(!('iss' in vc) || vc.iss === issuer);
  check(!('jti' in vc) || vc.jti === vc.id);
  if (Array.isArray(vc.type) && vc.type.includes('OpenBadgeCredential')) {
    const profile = object(vc.issuer);
    check(vc.type.length === 2 && Array.isArray(profile.type) && profile.type.length === 1 &&
      profile.type[0] === 'Profile' && text(profile.name) && vc.iss === issuer &&
      text(vc.jti) === vc.id && text(vc.sub) === object(vc.credentialSubject).id &&
      Number.isSafeInteger(vc.nbf) && Number.isSafeInteger(vc.exp));
  } else check(typeof vc.issuer === 'string');
  return { vc, issuer };
}

function instant(value: unknown) {
  const iso = text(value);
  check(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(iso));
  const time = Date.parse(iso);
  const normalized = iso.includes('.') ? iso : iso.slice(0, -1) + '.000Z';
  check(Number.isFinite(time) && new Date(time).toISOString() === normalized);
  return time;
}

// Home's pinned package supports PKH. Check the sibling SA document shape
// separately, preserving its distinct DID, proof suite and method fragment.
function smartAgentShape(vc: Document, proof: Document, chainId: number) {
  exact(vc, ['@context', 'id', 'type', 'issuer', 'validFrom', 'validUntil', 'credentialSubject',
    'definitionDigest', 'policyDigest', 'agreementDigest', 'credentialStatus', 'proof']);
  const issuer = text(vc.issuer);
  check(issuer.startsWith('did:sa:eip155:' + chainId + ':') && /:0x(?!0{40}$)[a-f0-9]{40}$/.test(issuer) &&
    issuer.split(':').length === 5 && proof.verificationMethod === issuer + '#account');
  exact(proof, ['type', 'verificationMethod', 'proofPurpose', 'custodyEpoch', 'proofValue']);
  check(Number.isSafeInteger(proof.custodyEpoch) && Number(proof.custodyEpoch) >= 0 && accountSignatureKind(proof.proofValue));
  check(Array.isArray(vc.type) && vc.type.length === 2 && /^[A-Za-z][A-Za-z0-9]*$/.test(text(vc.type[1])));
  check(Array.isArray(vc['@context']) && vc['@context'].length === 2 && /^[a-z][a-z0-9+.-]*:\S+$/.test(text(vc['@context'][1])));
  check(['definitionDigest', 'policyDigest', 'agreementDigest'].every(k => digest.test(text(vc[k]))));
  check(urn.test(text(vc.id)) && Array.isArray(vc.credentialStatus) && vc.credentialStatus.length === 2);
  const [revoke, suspend] = vc.credentialStatus.map(object);
  for (const entry of [revoke!, suspend!]) {
    exact(entry, ['id', 'type', 'statusPurpose', 'handle']);
    check(urn.test(text(entry.id)) && digest.test(text(entry.handle)));
  }
  check(revoke!.type === 'ApEasRevocationV1' && revoke!.statusPurpose === 'revocation' &&
    suspend!.type === 'ApAccountSuspensionV1' && suspend!.statusPurpose === 'suspension' &&
    new Set([vc.id, revoke!.id, suspend!.id]).size === 3 && revoke!.handle !== suspend!.handle);
}

export function inspectCredential(body: string, agent: Hex, chainId: number, now = Date.now()) {
  size(body);
  const pkh = formatDidPkhEip155({ chainId, address: agent });
  const caip = pkh.slice('did:pkh:'.length);
  const raw = body.trim();
  const file = raw.startsWith('{') ? json(raw) : undefined;
  const hasOpening = !!file && 'credential' in file;
  const web = !file ? webCredential(raw) : undefined;
  const vc = web?.vc ?? object(hasOpening ? file.credential : file);
  check(Array.isArray(vc['@context']) && vc['@context'][0] === VC_CONTEXT_V2);
  check(Array.isArray(vc.type) && vc.type.length > 1 && vc.type[0] === 'VerifiableCredential' &&
    vc.type.every(t => !!text(t)) && !vc.type.includes('VerifiablePresentation'));
  check(!('verifiableCredential' in vc) && !('presentation_submission' in vc));
  const type = text(vc.type.at(-1));
  const issuer = web?.issuer ?? text(vc.issuer);
  const subject = object(vc.credentialSubject);
  const claims = Object.keys(subject).filter(k => k !== 'id');
  check(claims.length > 0);
  const from = instant(vc.validFrom), until = instant(vc.validUntil);
  check(from < until && Number.isFinite(now));
  const format = web ? 'vc+jwt' : text(object(vc.proof).type);
  if (web) {
    check(typeof subject.id === 'string' || typeof vc.holder === 'string');
    if ('id' in subject) check(subject.id === pkh || subject.id === caip);
    if ('holder' in vc) check(vc.holder === caip || vc.holder === pkh);
    if ('sub' in vc) check(vc.sub === (subject.id ?? vc.holder));
    if ('nbf' in vc) check(vc.nbf === from / 1000);
    if ('exp' in vc) check(vc.exp === until / 1000);
  } else {
    const proof = object(vc.proof);
    check(proof.proofPurpose === 'assertionMethod');
    if (format === 'ApAccountProofV1') {
      check(subject.id === pkh && parseDidPkhEip155(issuer)?.chainId === chainId &&
        accountObjectFault('ApCredentialV1', vc) === null && proof.verificationMethod === accountVerificationMethod(issuer));
    } else {
      check(format === 'ApSmartAgentProofV1' && subject.id === 'did:sa:' + caip);
      smartAgentShape(vc, proof, chainId);
    }
    if (type === 'OrganizationMember') check(issuer !== subject.id && subject.member === true &&
      subject.organization === issuer.slice(issuer.indexOf('eip155:')));
    if (hasOpening) {
      exact(file, ['credential', 'agreement', 'anchorSalt']);
      check(digest.test(text(file.anchorSalt)) && accountDigest(object(file.agreement)) === vc.agreementDigest);
    }
  }
  const achievement = subject.achievement as { id?: unknown } | null;
  const profile = vc.credentialProfile as { definitionDigest?: unknown; policyDigest?: unknown } | null;
  return { body, format, issuer, type, claims, subject: text(subject.id ?? vc.holder), hasOpening,
    ...(typeof achievement?.id === 'string' ? { achievementId: achievement.id } : {}),
    ...(typeof profile?.definitionDigest === 'string' ? { definitionDigest: profile.definitionDigest } : {}),
    ...(typeof profile?.policyDigest === 'string' ? { policyDigest: profile.policyDigest } : {}),
    validFrom: text(vc.validFrom), validUntil: text(vc.validUntil), verification: 'unverified' as const,
    time: now < from ? 'Not yet valid' : now >= until ? 'Expired' : 'Within stated dates' };
}
export type CredentialInspection = ReturnType<typeof inspectCredential>;

export function inspectPresentationRequest(body: string, agent: Hex, chainId: number, now = Math.floor(Date.now()/1000)) {
  size(body);
  const doc = json(body);
  check(accountObjectFault('ApRequestV1', doc) === null);
  const q = doc as unknown as AccountRequestBody;
  const requester = q['verifier'];
  const proof = object(doc.proof);
  check(q.holder === formatDidPkhEip155({ chainId, address: agent }) && q.created <= now && now < q.expires &&
    parseDidPkhEip155(q.issuer)?.chainId === chainId && parseDidPkhEip155(requester)?.chainId === chainId &&
    proof.proofPurpose === 'authentication' && proof.verificationMethod === accountVerificationMethod(requester));
  return { requester, issuer: q.issuer, purpose: q.purpose, fields: [...new Set(q.queries.flatMap(query =>
    query.fields.map(field => field.slice('/credentialSubject/'.length))))],
    retentionSeconds: q.retentionSeconds, onwardSharing: q.onwardSharing, expires: q.expires };
}
