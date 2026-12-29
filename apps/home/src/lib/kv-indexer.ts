// A KV-backed IndexerPort (spec 227 §5): the persistent login-facet index that
// PROPOSES (iss,sub)->agent + credential->agent links. The on-chain port CONFIRMS
// (audit P1-3): an OIDC link stays `asserted`/login-grade (never on-chain-confirmed,
// P0-B); a custody link is confirmed by `isCustodian`. Keys are `facet:`-prefixed.
//
// Writes (enrollment) are performed by the broker ONLY after a custody-grade
// AgentSession of THAT agent authorizes them (spec 227 P0-C) — this module is the
// storage, not the authorization gate.

import { OWNER_CHOOSES_HOME_ROUTE } from './home-routing';
import type { IndexerPort, EvidenceLink } from '@agenticprimitives/identity-directory';
import type { CanonicalAgentId, CredentialPrincipal } from '@agenticprimitives/types';

/** Minimal KV surface (satisfied by a Cloudflare KVNamespace). */
export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

const oidcKey = (iss: string, sub: string): string => `facet:oidc:${iss}#${sub}`;
const credKey = (kind: string, id: string): string => `facet:cred:${kind}:${id}`;
const rotationKey = (iss: string, sub: string): string => `rotation:${iss}#${sub}`;
/** `ap:DefaultPersonChoice` — which of the people this credential custodies its home opens as. */
const defaultPersonKey = (kind: string, id: string): string => `default-person:${kind}:${id}`;

/** Spec 422 §3.3 — a facet is UNLINKED by appending a tombstone, never by deleting (SEC-009 stays append-only):
 *  `{ agent, assurance:'unverified', ref:'tombstone:<ref>' }`. A tombstone removes every EARLIER link of that agent
 *  under the key; a link appended AFTER it (re-linking the same address) counts again. */
const TOMBSTONE_PREFIX = 'tombstone:';
export const isTombstone = (l: EvidenceLink): boolean => l.ref.startsWith(TOMBSTONE_PREFIX);

/** The links that are LIVE after tombstones are applied, in append order. Pure; exported for the test. */
export function liveLinks(all: EvidenceLink[]): EvidenceLink[] {
  const out: EvidenceLink[] = [];
  for (const l of all) {
    if (isTombstone(l)) {
      for (let i = out.length - 1; i >= 0; i--) if (out[i]!.agent === l.agent) out.splice(i, 1);
      continue;
    }
    out.push(l);
  }
  return out;
}

async function readRawLinks(kv: KvLike, key: string): Promise<EvidenceLink[]> {
  const raw = await kv.get(key);
  if (!raw) return []; // empty is terminal (ADR-0013) — no fallback
  // SEC-009: facets are stored as an APPEND-ONLY array so historic enrollments are
  // preserved + auditable. Legacy single-object entries are read as a one-item list.
  try {
    const parsed = JSON.parse(raw) as EvidenceLink | EvidenceLink[];
    if (Array.isArray(parsed)) return parsed;
    return parsed && typeof parsed === 'object' && 'agent' in parsed ? [parsed] : [];
  } catch {
    return [];
  }
}

/** The live links under a key (tombstones applied). Every reader goes through here; the raw array stays the audit. */
async function readLinks(kv: KvLike, key: string): Promise<EvidenceLink[]> {
  return liveLinks(await readRawLinks(kv, key));
}

/** SEC-009: append-only facet writer. De-dupes by (agent, assurance, ref) — a second
 *  enrollment with identical evidence is idempotent; a new triple appends. Replaces
 *  the prior `kv.put` overwrite (which silently bridged agents on credKey collision). */
async function appendLink(kv: KvLike, key: string, link: EvidenceLink): Promise<void> {
  const existing = await readRawLinks(kv, key);
  // De-dupe against the LIVE set: a link that was tombstoned may be appended again (re-linking is real).
  if (liveLinks(existing).some((e) => e.agent === link.agent && e.assurance === link.assurance && e.ref === link.ref)) {
    return; // already present — no-op
  }
  await kv.put(key, JSON.stringify([...existing, link]));
}

/** Append a tombstone for `agent` under `key` — only when a live link of that agent exists (idempotent). */
async function tombstoneLink(kv: KvLike, key: string, agent: CanonicalAgentId, ref: string): Promise<boolean> {
  const existing = await readRawLinks(kv, key);
  if (!liveLinks(existing).some((e) => e.agent === agent)) return false;
  await kv.put(key, JSON.stringify([...existing, { agent, assurance: 'unverified', ref: `${TOMBSTONE_PREFIX}${ref}` } satisfies EvidenceLink]));
  return true;
}

/** A persistent IndexerPort over KV. Proposes only; the directory confirms on-chain. */
export function createKvIndexer(kv: KvLike): IndexerPort {
  return {
    agentsByCredential: (p: CredentialPrincipal) => readLinks(kv, credKey(p.kind, p.id)),
    agentsByOidcSubject: (iss: string, sub: string) => readLinks(kv, oidcKey(iss, sub)),
  };
}

/** Read the (iss,sub)->agent OIDC facet directly (login-grade resolution). OIDC has
 *  no on-chain presence, so it resolves from the indexer at `asserted`, NOT through
 *  the directory's on-chain confirmCandidates (which would drop it). spec 227 §5.
 *  SEC-009: returns the FIRST entry from the append-only list — preserves stable
 *  resolution for the demo while keeping the historical chain auditable. Multiple
 *  agents on the same (iss,sub) would be a misconfiguration; the directory's
 *  on-chain confirm step is where that would surface in production. */
export async function readOidcFacet(kv: KvLike, iss: string, sub: string): Promise<CanonicalAgentId | null> {
  const links = await readLinks(kv, oidcKey(iss, sub));
  return links[0]?.agent ?? null;
}

/** Record an (iss,sub)->agent login facet (login-grade). Broker-authorized only (P0-C).
 *  SEC-009: append-only — overwrite has been eliminated. */
export async function recordOidcFacet(
  kv: KvLike,
  iss: string,
  sub: string,
  agent: CanonicalAgentId,
): Promise<void> {
  await appendLink(kv, oidcKey(iss, sub), { agent, assurance: 'asserted', ref: 'kv-oidc' });
}

/** Retire an (iss,sub)->agent link by tombstone (the history stays). */
export async function unlinkOidcFacet(kv: KvLike, iss: string, sub: string, agent: CanonicalAgentId): Promise<boolean> {
  return tombstoneLink(kv, oidcKey(iss, sub), agent, 'kv-oidc');
}

// ── Email login facet (login-grade, asserted — structurally identical to the OIDC facet) ──────────
// Email proves inbox control, never on-chain custody. The KEY is SHA-256(normalized email) — the raw
// address is NEVER stored (privacy; the facet is a login pointer, not PII). `enroll.ts` rejects a
// `kind:'email'` facet the same way it rejects `oidc` (can't self-verify on-chain).
async function emailHash(email: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email.toLowerCase().trim()));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const emailFacetKey = (hash: string): string => `facet:email:${hash}`;

/** SHA-256(normalized email) — the facet key + the CredentialPrincipal.id. Exported so the verify
 *  route + invite redemption use the identical hash (never the raw address). */
export { emailHash };

export async function readEmailFacet(kv: KvLike, email: string): Promise<CanonicalAgentId | null> {
  const links = await readLinks(kv, emailFacetKey(await emailHash(email)));
  return links[0]?.agent ?? null;
}

/** Record an email->agent login facet (login-grade). Only written when a custody-grade session of the
 *  TARGET agent authorizes it (same security model as the Google link path). SEC-009: append-only. */
export async function recordEmailFacet(kv: KvLike, email: string, agent: CanonicalAgentId): Promise<void> {
  await appendLink(kv, emailFacetKey(await emailHash(email)), { agent, assurance: 'asserted', ref: 'kv-email' });
}

/** Spec 422 §3.3 — unlink an email from THIS agent (a tombstone; the facet history stays). `false` = it was not linked. */
export async function unlinkEmailFacet(kv: KvLike, email: string, agent: CanonicalAgentId): Promise<boolean> {
  return tombstoneLink(kv, emailFacetKey(await emailHash(email)), agent, 'kv-email');
}

// ── Email OWNERS — who a verified address belongs to, so people can find their friends by email ─────────────────
// Separate from the login facet on purpose: the facet decides which home an email-code sign-in opens (and a
// Google-verified address must not change that), while this index only answers "is someone with this address
// here". Written from every verified sign-in (Google's verified email, an email code), keyed by the address's
// SHA-256 like the facet. A person can stop being found this way (`setFindableByEmail`); owner-choice deployments require
// an explicit opt-in. The private index also supports redeeming an invitation.
const emailOwnerKey = (hash: string): string => `owner:email:${hash}`;
const findableKey = (agent: string): string => `findable:email:${(agent.match(/0x[0-9a-fA-F]{40}$/)?.[0] ?? agent).toLowerCase()}`;

export async function recordEmailOwner(kv: KvLike, email: string, agent: CanonicalAgentId): Promise<void> {
  if (!email.trim()) return;
  await appendLink(kv, emailOwnerKey(await emailHash(email)), { agent, assurance: 'asserted', ref: 'verified-email' });
}

export async function isFindableByEmail(kv: KvLike, agent: string): Promise<boolean> {
  const value = await kv.get(findableKey(agent));
  return OWNER_CHOOSES_HOME_ROUTE ? value === 'on' : value !== 'off';
}

export async function setFindableByEmail(kv: KvLike, agent: string, on: boolean): Promise<void> {
  await kv.put(findableKey(agent), on ? 'on' : 'off');
}

/** The people a verified address belongs to who let themselves be found by it (usually one). An email sign-in
 *  facet proves the address as well, so homes made before this index existed are found too. */
export async function ownersOfEmailHash(kv: KvLike, hash: string): Promise<CanonicalAgentId[]> {
  const links = [...(await readLinks(kv, emailOwnerKey(hash))), ...(await readLinks(kv, `facet:email:${hash}`))];
  const agents = [...new Set(links.map((l) => l.agent))];
  const findable = await Promise.all(agents.map((a) => isFindableByEmail(kv, a)));
  return agents.filter((_, i) => findable[i]);
}

/** EVERY agent a verified address belongs to — owners and sign-in facets, findable or not. For checking that the person
 *  accepting something sent to an address IS that address's person (an invitation), never for finding anyone. */
export async function agentsOfEmailHash(kv: KvLike, hash: string): Promise<string[]> {
  const links = [...(await readLinks(kv, emailOwnerKey(hash))), ...(await readLinks(kv, `facet:email:${hash}`))];
  return [...new Set(links.map((l) => (String(l.agent).match(/0x[0-9a-fA-F]{40}$/)?.[0] ?? String(l.agent)).toLowerCase()))];
}

/** Hash-keyed variants for the invite magic-link path — the redeeming server holds only the invited
 *  email's SHA-256 (blast-zone: the raw address was never stored), so it reads/writes the facet by hash.
 *  Identical to `readEmailFacet`/`recordEmailFacet` otherwise (the hash IS the facet key). */
export async function readEmailFacetByHash(kv: KvLike, hash: string): Promise<CanonicalAgentId | null> {
  const links = await readLinks(kv, emailFacetKey(hash));
  return links[0]?.agent ?? null;
}
export async function recordEmailFacetByHash(kv: KvLike, hash: string, agent: CanonicalAgentId): Promise<void> {
  await appendLink(kv, emailFacetKey(hash), { agent, assurance: 'asserted', ref: 'kv-email-invite' });
}

// ── Phone (SMS) login facet (login-grade, asserted — structurally identical to the email facet) ──────
// Phone proves telecom-address control (verified via Twilio Verify, spec 320), never on-chain custody.
// The KEY is SHA-256(E.164) — the raw number is NEVER stored (privacy). `enroll.ts` rejects a
// `kind:'phone'` facet the same way it rejects `email`/`oidc`. NOTE (spec 320 §hardening): the phone-number
// space is enumerable, so a plaintext SHA-256 is reversible by brute force in a KV-leak scenario; a keyed
// HMAC blind index (`HMAC(PHONE_LOOKUP_SECRET, e164)`) is the documented hardening — deferred here to keep
// the derivation secret-free (a rotating lookup secret would orphan every phone-bootstrapped home).
async function phoneHash(phoneE164: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(phoneE164.trim()));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const phoneFacetKey = (hash: string): string => `facet:phone:${hash}`;

/** SHA-256(E.164 phone) — the facet key + the CredentialPrincipal.id. Exported so the verify route uses
 *  the identical hash (never the raw number). The caller normalizes to E.164 BEFORE hashing. */
export { phoneHash };

export async function readPhoneFacet(kv: KvLike, phoneE164: string): Promise<CanonicalAgentId | null> {
  const links = await readLinks(kv, phoneFacetKey(await phoneHash(phoneE164)));
  return links[0]?.agent ?? null;
}

/** Record a phone->agent login facet (login-grade). SEC-009: append-only. */
export async function recordPhoneFacet(kv: KvLike, phoneE164: string, agent: CanonicalAgentId): Promise<void> {
  await appendLink(kv, phoneFacetKey(await phoneHash(phoneE164)), { agent, assurance: 'asserted', ref: 'kv-phone' });
}

/** Spec 422 §3.3 — unlink a phone from THIS agent (a tombstone; the facet history stays). `false` = it was not linked. */
export async function unlinkPhoneFacet(kv: KvLike, phoneE164: string, agent: CanonicalAgentId): Promise<boolean> {
  return tombstoneLink(kv, phoneFacetKey(await phoneHash(phoneE164)), agent, 'kv-phone');
}

/** Read the per-(iss,sub) Google × KMS custody rotation (spec 235 §5b). Default 0 — the first
 *  home. The custody gate derives `C_sub(iss,sub,rotation)`, so the broker + demo-a2a must agree. */
export async function readRotation(kv: KvLike, iss: string, sub: string): Promise<number> {
  const raw = await kv.get(rotationKey(iss, sub));
  const n = raw ? Number.parseInt(raw, 10) : 0;
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

/** Bump the rotation → the next Google sign-in derives a FRESH home ("use Google for a new home").
 *  Returns the new rotation. The old home is left behind (still server-custodied), per spec 235 §5b. */
export async function bumpRotation(kv: KvLike & {
  createIfAbsent?(key: string, value: string): Promise<boolean>;
  compareAndSet?(key: string, expected: string, replacement: string | null): Promise<boolean>;
}, iss: string, sub: string, expected: number): Promise<number | null> {
  // A repeated old session must never advance the next, possibly undeployed
  // account. Compare the exact stored counter and only write this session's successor.
  if (!Number.isSafeInteger(expected) || expected < 0 || expected >= Number.MAX_SAFE_INTEGER) return null;
  const key = rotationKey(iss, sub);
  const raw = await kv.get(key);
  if ((raw ?? '0') !== String(expected)) return null;
  const next = expected + 1;
  const changed = raw === null
    ? await kv.createIfAbsent?.(key, String(next))
    : await kv.compareAndSet?.(key, raw, String(next));
  return changed === true ? next : null;
}

/** Record a credential->agent link the indexer PROPOSES (the on-chain port confirms).
 *  SEC-009: append-only — overwrite has been eliminated. Idempotent for duplicate
 *  enrollments; multiple distinct agents on the same credential surface naturally to
 *  the directory's confirm step (no silent agent-bridging on credKey collision). */
export async function recordCredentialFacet(
  kv: KvLike,
  p: CredentialPrincipal,
  agent: CanonicalAgentId,
): Promise<void> {
  await appendLink(kv, credKey(p.kind, p.id), { agent, assurance: 'asserted', ref: 'kv-cred' });
}

/** Standalone read of a credential->agent facet. Needed for passkey login to resolve a passkey that is a
 *  SECONDARY custodian of a KMS/social home (phone/email/google) — whose SA is NOT derived from the passkey,
 *  so derivation alone lands on the wrong (passkey-direct) address. Returns the CHOSEN agent (see
 *  `readDefaultPerson`) and otherwise the first linked one. */
export async function readCredentialFacet(kv: KvLike, kind: string, id: string): Promise<CanonicalAgentId | null> {
  const links = await readLinks(kv, credKey(kind, id));
  if (links.length === 0) return null;
  const chosen = await readDefaultPerson(kv, kind, id);
  // The choice only counts while it still names one of this credential's own agents: a pin left behind by an
  // agent that is no longer linked must not resolve, and must not be silently "corrected" into another.
  if (chosen && links.some((l) => l.agent === chosen)) return chosen;
  return links[0]?.agent ?? null;
}

/** Every agent this credential custodies, in the order they were enrolled. The set a choice is made FROM. */
export async function listCredentialAgents(kv: KvLike, kind: string, id: string): Promise<CanonicalAgentId[]> {
  return [...new Set((await readLinks(kv, credKey(kind, id))).map((l) => l.agent))];
}

/**
 * WHICH OF MY PEOPLE AM I, BY DEFAULT — `ap:DefaultPersonChoice` (core.ttl).
 *
 * A custodian may hold several person agents: their own name, and a trail name, a pen name, a part in a
 * game. Until this existed the Home resolved whichever was linked FIRST, which is an accident of enrolment
 * order rather than an answer.
 *
 * THE PIN IS A PREFERENCE AND IT IS NOT APPEND-ONLY, unlike the links it chooses between. That is the whole
 * distinction: the links are evidence of custody and may never be rewritten (SEC-009), while this is the
 * custodian saying which of them they meant, and saying it again later is the normal case rather than
 * tampering. It can introduce nothing — `setDefaultPerson` refuses an agent the credential does not already
 * custody, so no write here can bridge a credential to an agent that enrolment did not.
 */
export async function readDefaultPerson(kv: KvLike, kind: string, id: string): Promise<CanonicalAgentId | null> {
  const raw = await kv.get(defaultPersonKey(kind, id));
  return raw ? (raw as CanonicalAgentId) : null;
}

/** Choose. Refuses an agent this credential does not already custody — the pin selects, it never links. */
export async function setDefaultPerson(kv: KvLike, kind: string, id: string, agent: CanonicalAgentId): Promise<void> {
  const links = await readLinks(kv, credKey(kind, id));
  if (!links.some((l) => l.agent === agent)) {
    throw new Error('default_person_not_custodied: choose one of the agents this credential already holds');
  }
  await kv.put(defaultPersonKey(kind, id), agent);
}
