// Spec 461 §6. The estate's private reader checks the holder's one-use
// presentation. No credential or claim travels to the browser or chain.
import type { Hex } from 'viem';
import { accreditedPolicy, type AccreditedBadgePolicy } from '../../src/lib/estate-services';

const url = 'https://badge-gate.internal/evaluate';
const digest = (s: unknown): s is Hex => typeof s === 'string' && /^0x[0-9a-f]{64}$/.test(s) && !/^0x0+$/.test(s);
const account = (s: unknown) => typeof s === 'string' && /^eip155:[1-9]\d*:0x[0-9a-f]{40}$/.test(s) && !/:0x0+$/.test(s);
const reference = (s: unknown) => typeof s === 'string' && /^[a-zA-Z0-9_-]{22,128}$/.test(s);
export interface BadgeQuestion {
  policy: AccreditedBadgePolicy; subject: string; audience: string; presentationRef: string;
  now: number; requestDigest: Hex;
}
interface BadgeMatch {
  decision: 'match'; subject: string; audience: string; requestDigest: Hex;
  credentialDigest: Hex; definitionDigest: Hex; policyDigest: Hex; rootDigest: Hex;
  checkedAt: number; freshUntil: number;
}
export interface BadgeBinding { fetch(request: Request): Promise<Response> }
function matches(r: BadgeMatch, q: BadgeQuestion, at: number) {
  return r.decision === 'match' && r.subject === q.subject && r.audience === q.audience &&
    r.requestDigest === q.requestDigest && digest(r.credentialDigest) &&
    r.definitionDigest === q.policy.definitionDigest && r.policyDigest === q.policy.policyDigest &&
    r.rootDigest === q.policy.rootDigest && r.checkedAt === q.now && Number.isSafeInteger(r.freshUntil) &&
    r.checkedAt <= at && r.freshUntil > at;
}
/** Executed in the separate private reader Worker with the deployment's pinned
 * Core SDK and registry readers. The reader authenticates holder possession and
 * scoped consent before opening the presentation. Core consumes it atomically. */
export function createOpenBadgeGateBinding<Readers>(deps: {
  audience: string;
  policy: AccreditedBadgePolicy;
  now(): number;
  readers: Readers;
  readAuthorizedPresentation(question: BadgeQuestion): Promise<{
    subject: string; audience: string; requestDigest: Hex; presentationRef: string;
    credential: string; recipient: string;
  } | null>;
  evaluateOpenBadgeGate(input: BadgeQuestion & { credential: string; readers: Readers & { recipient: string } }): Promise<BadgeMatch | { decision: 'deny' | 'indeterminate' }>;
}): BadgeBinding {
  const policy = accreditedPolicy(deps.policy);
  const refuse = () => Response.json({ decision: 'deny' }, { status: 403, headers: { 'cache-control': 'no-store' } });
  return { async fetch(request) {
    try {
      if (request.method !== 'POST' || request.url !== url || request.headers.get('content-type') !== 'application/json') return refuse();
      const text = await request.text();
      if (text.length > 2048) return refuse();
      const q = JSON.parse(text) as BadgeQuestion;
      if (Object.keys(q).length !== 6 || !reference(q.presentationRef) || !digest(q.requestDigest) ||
          !account(q.subject) || !account(q.audience) || q.audience !== deps.audience ||
          JSON.stringify(accreditedPolicy(q.policy)) !== JSON.stringify(policy) ||
          !Number.isSafeInteger(q.now) || q.now > deps.now() || deps.now() - q.now > 5) return refuse();
      const presented = await deps.readAuthorizedPresentation(structuredClone(q));
      if (!presented || presented.subject !== q.subject || presented.audience !== q.audience ||
          presented.requestDigest !== q.requestDigest || presented.presentationRef !== q.presentationRef ||
          typeof presented.recipient !== 'string' || !/^(urn:|did:|https:\/\/)\S+$/.test(presented.recipient) ||
          typeof presented.credential !== 'string' || !presented.credential || presented.credential.length > 48_000) return refuse();
      // Recipient is established for this exact subject by the holder proof,
      // never configured once for the whole estate or read from an unsigned request.
      const result = await deps.evaluateOpenBadgeGate({ ...structuredClone(q), credential: presented.credential,
        readers: { ...deps.readers, recipient: presented.recipient } });
      if (result.decision !== 'match' || !matches(result, q, deps.now())) return refuse();
      const { decision, subject, audience, requestDigest, credentialDigest, definitionDigest,
        policyDigest, rootDigest, checkedAt, freshUntil } = result;
      return Response.json({ decision, subject, audience, requestDigest, credentialDigest, definitionDigest,
        policyDigest, rootDigest, checkedAt, freshUntil }, { headers: { 'cache-control': 'no-store' } });
    } catch { return refuse(); }
  } };
}

export async function consumedBadge(service: BadgeBinding, q: BadgeQuestion, now: () => number, expiry: number) {
  try {
    if (!reference(q.presentationRef)) return false;
    const res = await service.fetch(new Request(url, { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(q) }));
    if (res.status !== 200 || res.redirected || !res.headers.get('content-type')?.startsWith('application/json')) return false;
    const result = await res.json() as BadgeMatch;
    const at = now();
    return matches(result, q, at) && at < expiry && result.freshUntil >= expiry;
  } catch { return false; }
}
