// THE ESTATE ISSUER'S CREDENTIAL TYPES (Ring 0 spec 465 D1, D11, D12, §6.3 rule 7).
//
// "A credential type is data." The estate's Connect agent is ONE issuer with ONE issuance path: the runtime asks, the
// issuer vault keeps the observation and the status slots, the independent approver and the evidence authority each
// rebuild and check the same document, and the key service signs it. What differs between types is a row of this
// table: the type's ids, its definition and policy, how its credential is built and recognised, how long it lives,
// where the holder keeps it, and the one piece of per-type code, its EVIDENCE CHECK (spec 465 D2).
//
// Rows:
//   member   Estate Member. Evidence: a session whose credential custodies the agent on chain now (`custody-now-v1`).
//   email    Email Verified as the estate observed it. Evidence: a mailbox challenge receipt, at most five minutes
//            old, for this agent, used for one issuance (`mailbox-challenge-v1`, spec 465 §6.3 rules 2 and 3).
//   name     Name Registered, on a Home whose estate attests its own chain's registry. Evidence: that registry names
//            the agent as the name's owner now (`name-owner-now-v1`).
//
// The names (ids, labels, record keys, lifetimes) are in @ap-home/shared/estate-credential-types, because the Home and
// the vault read them without the credential packages. This file adds the builders and the checks to the same rows.
// It holds no key and signs nothing.
import { PERSON_HOMES } from '@ap-home/shared/person-access';
import {
  buildOpenBadge, credentialDigestOf, credentialProfileDigests, matchesOpenBadge, parseIssuerDidWeb, VC_JWT_TYP,
  type CredentialTypeDefinitionV1, type CredentialTypePolicyV1,
} from '@agenticprimitives/verifiable-credentials';
import {
  ESTATE_CREDENTIAL_TYPE_KEYS, ESTATE_CREDENTIAL_TYPE_NAMES, estateCredentialKeysAt, estateCredentialTypeKeyOf,
  type EstateIssuanceKey, type EstateCredentialTypeKey, type EstateCredentialTypeNames,
} from '@ap-home/shared/estate-credential-types';

export {
  ESTATE_CREDENTIAL_TYPE_IDS, ESTATE_CREDENTIAL_TYPE_KEYS, estateCredentialKeysAt, estateVcFacetCredentialTypes, isEstateCredentialTypeKey,
  type EstateCredentialTypeId, type EstateIssuanceKey, type EstateCredentialTypeKey, type EstateCredentialTypeNames,
} from '@ap-home/shared/estate-credential-types';

type Hex32 = `0x${string}`;

// ── what a row builds ───────────────────────────────────────────────────────────────────────────────────────────

/** Who a credential is for and who it is from. From the estate's own settings, never from the credential. */
export interface EstateCredentialExpectation {
  homeOrigin: string;
  /** `did:web:<home host>:a:<issuer agent>`: the estate's Connect service agent. */
  issuerDid: string;
  chainId: number;
  /** The holder's agent. */
  member: string;
}
export interface EstateCredentialInput extends EstateCredentialExpectation {
  estateName: string;
  /** A UUID: the credential's id, `urn:uuid:<id>`. */
  id: string;
  /** Unix seconds. The credential runs from here for the row's lifetime. */
  from: number;
  /** The two entries from `bitstringStatusEntries`, at the slot the issuer reserved. */
  credentialStatus: readonly { statusPurpose: string }[];
  /** The name row only: the registered name, as its kept evidence states it. */
  name?: string;
}
/** The public resources of a type, for one Home. A function of the origin only, so the issuer, the holder and an
 *  outside verifier each derive the same digests and compare them with the ones pinned in the credential. */
export interface EstateCredentialProfile {
  schema: Record<string, unknown>;
  definition: CredentialTypeDefinitionV1;
  policy: CredentialTypePolicyV1;
  pins: { definitionDigest: Hex32; policyDigest: Hex32 };
  /** The JSON-LD terms a credential of this type carries inline; absent for a type whose context is a public URL. */
  context?: Record<string, string>;
}

/** A definition the caller has already checked against its own pins, and the pinned policy digest. */
export interface EstateCredentialPinned { definition: CredentialTypeDefinitionV1; policyDigest: Hex32 }

// ── a row's evidence check ──────────────────────────────────────────────────────────────────────────────────────

/** The credential a session was proved by, as the chain names it (stands-for.ts `ActorCredential`). */
export type MembershipCustody = { kind: 'eoa'; address: `0x${string}` } | { kind: 'passkey'; digest: `0x${string}` };
/** What the issuer was shown, per evidence kind. It is kept with the first observation and rechecked by every layer. */
export type EstateEvidence =
  | { kind: 'custody-session'; custody: MembershipCustody }
  | { kind: 'mailbox-challenge'; receipt: string }
  | { kind: 'reserved-session'; receipt: string }
  /** `receipt` is the name itself. It proves nothing: the registry read is the check. */
  | { kind: 'name-ownership'; receipt: string };

/** One issuance, as every checking layer knows it. `evidence` is untrusted until the row's check accepts it. */
export interface EstateEvidenceOrder {
  estate: string;
  chainId: number;
  /** The holder's agent, lowercase. */
  member: string;
  /** The issuance's operation digest. A mailbox receipt is spent for exactly one of these. */
  operation: string;
  /** Unix seconds: when the issuer first observed the connection. The credential is valid from here. */
  observedAt: number;
  evidence: unknown;
}

/**
 * PORT. Verify a `MailboxChallengeReceiptV1` compact JWS (spec 465 §6.3 rule 2) against a pinned key, and say what it
 * attests. The implementation is the pure verifier in apps/shared (`mailbox-receipt.ts`) bound to the layer's pinned
 * public key. `expected.agent` is the holder's agent as lowercase CAIP-10; `now` is Unix seconds. An expired receipt,
 * a receipt for another estate, origin, audience or agent, and a bad signature are all `{ ok: false }`.
 */
export type VerifyMailboxReceipt = (jws: string, expected: { estate: string; origin: string; audience: string; agent: string; now: number }) =>
  Promise<{ ok: true; addressCommitment: string; jti: string; checkedAt: number } | { ok: false; reason: string }>;

/**
 * PORT. The single-use ledger for mailbox receipts, one per checking layer, durable in that layer's own storage.
 * `claim` answers true when `jti` has never been claimed, or was claimed by this same `operation` (every layer checks
 * the same issuance more than once); false when another operation holds it. The first claim wins, atomically. An
 * entry may be dropped after `expiresAt` (Unix seconds): the receipt itself is refused from then on.
 */
export interface MailboxReceiptLedger {
  claim(jti: string, operation: string, expiresAt: number): Promise<boolean>;
}

/** What a layer gives a row's check. A layer supplies only what it can read itself; a missing port is a refusal. */
export interface EstateEvidencePorts {
  reserved?(order: EstateEvidenceOrder): Promise<boolean>;
  /** Unix seconds, the layer's own clock. */
  now(): number;
  /** Does this credential custody the member's agent on the estate's chain now? The layer's own chain read. */
  custodies?(member: string, custody: MembershipCustody): Promise<boolean>;
  /** Does the estate's own registry name this agent as the name's owner now? The layer's own chain read. */
  ownsName?(order: Pick<EstateEvidenceOrder, 'estate' | 'chainId' | 'member'>, name: string): Promise<boolean>;
  /** The mailbox challenge as this layer pins it: the Home origin, the receipt's audience, the verifier, the ledger. */
  mailbox?: { origin: string; audience: string; verifyMailboxReceipt?: VerifyMailboxReceipt; receipts?: MailboxReceiptLedger };
}
export interface EstateEvidenceRefusal { refused: string }
/** The one piece of per-type code. True, or why not. It never throws: a port that throws is a refusal. */
export type EstateEvidenceCheck = (order: EstateEvidenceOrder, ports: EstateEvidencePorts) => Promise<true | EstateEvidenceRefusal>;

export interface EstateCredentialTypeRow extends Omit<EstateCredentialTypeNames,'key'> {
  readonly key: EstateIssuanceKey;
  /** The definition and policy builders, with their digests (`pins`). */
  profile(homeOrigin: string): EstateCredentialProfile;
  /** The credential's subject. */
  subject(input: EstateCredentialInput): Record<string, unknown>;
  /** The unsecured credential, ready for `issueVcJwt` under the issuer's facet. Refuses an issuer on another host. */
  build(input: EstateCredentialInput): Record<string, unknown>;
  /** Is this exactly the row's credential for this person from this issuer? Under the origin's own definition and
   *  policy, or under `pinned` when the caller holds an operator's pins and a definition already checked against them
   *  (the evidence authority: its pins decide, never this code's idea of the profile). */
  matches(vc: Record<string, unknown>, expected: EstateCredentialExpectation, pinned?: EstateCredentialPinned): boolean;
  /** The credential's validity in Unix seconds, or null when it does not state one the row accepts. */
  interval(vc: Record<string, unknown>): { from: number; until: number } | null;
  evidence: EstateEvidenceCheck;
}

// ── shared pieces ───────────────────────────────────────────────────────────────────────────────────────────────

const origin = (value: string) => {
  const url = new URL(value);
  if (value !== url.origin || url.protocol !== 'https:' || url.port || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname))
    throw new TypeError('An estate membership profile needs the Home’s own https origin');
  return value;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ownIssuer = (input: { homeOrigin: string; issuerDid: string }) => {
  const issuer = parseIssuerDidWeb(input.issuerDid);
  if (!issuer || issuer.host !== new URL(input.homeOrigin).hostname) throw new TypeError('The estate issues its own membership');
};

/** The holder's id in a member credential: their agent as a `did:pkh` account (no email, no name, nothing else). */
export const memberDid = (chainId: number, agent: string): string => {
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || !/^0x[0-9a-fA-F]{40}$/.test(agent) || /^0x0{40}$/.test(agent))
    throw new TypeError('A member is an agent on a chain');
  return `did:pkh:eip155:${chainId}:${agent.toLowerCase()}`;
};
/** The holder as CAIP-10, lowercase: what a plain credential's `holder` and a mailbox receipt's `agent` carry. */
export const memberAccount = (chainId: number, agent: string): string => memberDid(chainId, agent).slice('did:pkh:'.length);

const refuse = (refused: string): EstateEvidenceRefusal => ({ refused });
const word = (v: unknown) => typeof v === 'string' && /^[a-z][a-z_]{1,40}$/.test(v) ? v : 'other';
const custodyOf = (v: unknown): MembershipCustody | null => {
  const c = v as { kind?: unknown; address?: unknown; digest?: unknown } | null;
  if (!c || typeof c !== 'object' || Object.keys(c).length !== 2) return null;
  if (c.kind === 'eoa' && typeof c.address === 'string' && /^0x(?!0{40}$)[0-9a-fA-F]{40}$/.test(c.address)) return { kind: 'eoa', address: c.address as `0x${string}` };
  if (c.kind === 'passkey' && typeof c.digest === 'string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(c.digest)) return { kind: 'passkey', digest: c.digest as Hex32 };
  return null;
};
const orderOk = (o: EstateEvidenceOrder) => !!o && /^[a-z][a-z0-9-]{1,30}$/.test(String(o.estate)) && Number.isSafeInteger(o.chainId) && o.chainId > 0 &&
  /^0x(?!0{40}$)[0-9a-f]{40}$/.test(String(o.member)) && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(String(o.operation)) &&
  Number.isSafeInteger(o.observedAt) && o.observedAt > 0;

/** A compact JWS small enough to be a mailbox receipt. Shape only: the verifier port decides everything else. */
export const isReceiptJws = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 2048 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(v);
/** Seconds a mailbox receipt is evidence for after the code was checked (spec 465 §6.3 rule 3). */
export const MAILBOX_EVIDENCE_SECONDS = 300;
/** How far a receipt's `checkedAt` may be ahead of the issuer's first observation (clocks on two hosts). */
const MAILBOX_SKEW_SECONDS = 5;

// ── row: member ─────────────────────────────────────────────────────────────────────────────────────────────────

const memberNames = ESTATE_CREDENTIAL_TYPE_NAMES.member;

function memberProfile(homeOrigin: string): EstateCredentialProfile {
  const base = origin(homeOrigin) + '/credentials/' + memberNames.resource;
  const schema = {
    $id: base + '/subject.json', $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object',
    properties: {
      id: { type: 'string' }, type: { const: ['AchievementSubject'] },
      achievement: { type: 'object', properties: { id: { const: memberNames.typeId } }, required: ['id'] },
    },
    required: ['id', 'type', 'achievement'], additionalProperties: false,
  };
  const definition: CredentialTypeDefinitionV1 = {
    id: memberNames.typeId, version: '1', jsonSchema: { uri: schema.$id, digest: credentialDigestOf(schema) },
    openBadge: {
      achievementType: memberNames.achievementType,
      criteria: 'The person connected to this estate’s Home with a credential that controls their own agent, and the estate accepted them as a member. The estate may suspend or revoke membership.',
    },
    issuerKinds: ['service'], disclosure: { alwaysDisclosed: ['achievement'], selectivelyDisclosable: [] },
  };
  const definitionDigest = credentialDigestOf(definition);
  const policy: CredentialTypePolicyV1 = {
    type: 'CredentialTypePolicyV1', version: '1', definitionDigest,
    subjectKinds: ['person'], issuerKinds: ['service'], assurance: memberNames.assurance,
    // What the estate must have seen before it issues: a session whose credential custodies the agent on chain now.
    requiredEvidence: [memberNames.evidenceKind], maxEvidenceAgeSeconds: 300, maxLifetimeSeconds: memberNames.lifetimeSeconds,
    statusMethods: ['BitstringStatusListEntry'], suites: [VC_JWT_TYP],
    // The holder may show it to the estate's own payment gate, and to anybody else they choose.
    requests: ['estate-sponsorship', 'peer-verification'].map((purpose) => ({
      purpose, selectors: ['achievement'], maxRetentionSeconds: 0, onwardSharing: false,
    })),
  };
  const pins = credentialProfileDigests(definition, policy);
  return { schema, definition, policy, pins };
}

/** The unsecured member credential, typed as the Open Badge it is. The member row's `build`. */
export function buildEstateMembership(input: EstateCredentialInput) {
  return memberBadge(input, memberProfile(input.homeOrigin));
}
function memberBadge(input: EstateCredentialInput, {definition, pins}: EstateCredentialProfile) {
  ownIssuer(input);
  if (!UUID.test(input.id)) throw new TypeError('A credential id is a UUID');
  return buildOpenBadge({
    definition, policyDigest: pins.policyDigest, id: 'urn:uuid:' + input.id, issuerDid: input.issuerDid,
    issuerName: input.estateName, recipient: memberDid(input.chainId, input.member),
    name: `Member of ${input.estateName}`, description: `A member of the ${input.estateName} estate.`,
    from: input.from, until: input.from + memberNames.lifetimeSeconds, credentialStatus: input.credentialStatus,
  });
}

/** THE MEMBER RULE (`custody-now-v1`): the session's credential custodies the member's agent on the estate's chain
 *  now, read by the layer itself. Naming a credential proves nothing; the chain read is the check. */
const memberEvidence: EstateEvidenceCheck = async (order, ports) => {
  try {
    const e = order?.evidence as { kind?: unknown; custody?: unknown } | null;
    const custody = e && typeof e === 'object' && e.kind === memberNames.evidenceKind ? custodyOf(e.custody) : null;
    if (!orderOk(order) || !custody) return refuse('custody_evidence_missing');
    if (!ports.custodies) return refuse('custody_reader_absent');
    return await ports.custodies(order.member, custody) === true ? true : refuse('custody_not_current');
  } catch { return refuse('custody_check_failed'); }
};

// ── row: email ──────────────────────────────────────────────────────────────────────────────────────────────────

const emailNames = ESTATE_CREDENTIAL_TYPE_NAMES.email;
const VC_CONTEXT_V2 = 'https://www.w3.org/ns/credentials/v2';
const canonicalTime = (s: unknown): s is string => typeof s === 'string' && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;

/**
 * Modelled on the federation station's Email Verified (ap-federation `apps/federated-email/src/email-resources.ts`):
 * the same subject schema, the same inline terms, the same disclosure and request rules. It differs where spec 465
 * §6.3 says it must: its own type id, the estate's origin, assurance `estate-observed-mailbox`, and one required
 * evidence kind (`mailbox-challenge`; the station's second kind, `holder-binding`, is its proof from another estate's
 * holder, which an estate issuing to its own signed-in person does not have).
 */
function emailProfile(homeOrigin: string): EstateCredentialProfile {
  const base = origin(homeOrigin) + '/credentials/' + emailNames.resource;
  const terms = homeOrigin + '/credentials/terms/v1';
  const context = Object.fromEntries(['holder', 'credentialProfile', 'definitionDigest', 'policyDigest', 'mailboxVerified']
    .map((term) => [term, terms + '#' + term]));
  const schema = {
    $id: base + '/subject.json', $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object', properties: { mailboxVerified: { const: true } }, required: ['mailboxVerified'], additionalProperties: false,
  };
  const definition: CredentialTypeDefinitionV1 = {
    id: emailNames.typeId, version: '1', jsonSchema: { uri: schema.$id, digest: credentialDigestOf(schema) },
    issuerKinds: ['service'], disclosure: { alwaysDisclosed: ['mailboxVerified'], selectivelyDisclosable: [] },
  };
  const definitionDigest = credentialDigestOf(definition);
  const policy: CredentialTypePolicyV1 = {
    type: 'CredentialTypePolicyV1', version: '1', definitionDigest,
    subjectKinds: ['person'], issuerKinds: ['service'], assurance: emailNames.assurance,
    // What the estate must have seen: a mailbox challenge the person answered, at most five minutes before issuance.
    requiredEvidence: [emailNames.evidenceKind], maxEvidenceAgeSeconds: MAILBOX_EVIDENCE_SECONDS, maxLifetimeSeconds: emailNames.lifetimeSeconds,
    statusMethods: ['BitstringStatusListEntry'], suites: [VC_JWT_TYP],
    requests: ['name-sponsorship', 'peer-verification'].map((purpose) => ({
      purpose, selectors: ['mailboxVerified'], maxRetentionSeconds: 0, onwardSharing: false,
    })),
  };
  const pins = credentialProfileDigests(definition, policy);
  return { schema, definition, policy, pins, context };
}

/** The subject says one thing: a mailbox was verified. It carries no address, no commitment and no name, exactly as
 *  the federation station's subject does. The address commitment stays in the receipt, in the issuer's vault. */
const emailSubject = (): Record<string, unknown> => ({ mailboxVerified: true });

/** What the two plain rows (email, name) differ in. */
interface PlainRow { names: Omit<EstateCredentialTypeNames, 'key'>; profile(homeOrigin: string): EstateCredentialProfile; subject(input: EstateCredentialInput): Record<string, unknown> }
const emailRow: PlainRow = { names: emailNames, profile: emailProfile, subject: emailSubject };
const nameRow: PlainRow = { names: ESTATE_CREDENTIAL_TYPE_NAMES.name, profile: (o) => nameProfile(o), subject: (i) => nameSubject(i) };

function buildPlain(row: PlainRow, input: EstateCredentialInput, pinned?: EstateCredentialPinned): Record<string, unknown> {
  const own = row.profile(input.homeOrigin);
  const { context } = own;
  const pins = pinned ? { definitionDigest: credentialDigestOf(pinned.definition), policyDigest: pinned.policyDigest } : own.pins;
  ownIssuer(input);
  if (!UUID.test(input.id)) throw new TypeError('A credential id is a UUID');
  const until = input.from + row.names.lifetimeSeconds;
  if (!Number.isSafeInteger(input.from) || input.from < 0 || !Array.isArray(input.credentialStatus) || input.credentialStatus.length !== 2 ||
      !['suspension', 'revocation'].every((p) => input.credentialStatus.some((s) => s.statusPurpose === p)))
    throw new TypeError('Invalid credential profile');
  // The same member order as the federation station's document, so one exact-document verifier reads both.
  return {
    '@context': [VC_CONTEXT_V2, context], id: 'urn:uuid:' + input.id, type: ['VerifiableCredential', ...row.names.vcTypes],
    issuer: input.issuerDid, holder: memberAccount(input.chainId, input.member),
    validFrom: new Date(input.from * 1000).toISOString(), validUntil: new Date(until * 1000).toISOString(),
    credentialSubject: row.subject(input), credentialProfile: { ...pins }, credentialStatus: structuredClone(input.credentialStatus),
  };
}

const emailInterval = (vc: Record<string, unknown>) => {
  const { validFrom, validUntil } = vc;
  if (!canonicalTime(validFrom) || !canonicalTime(validUntil)) return null;
  const from = Date.parse(validFrom) / 1000, until = Date.parse(validUntil) / 1000;
  return Number.isSafeInteger(from) && Number.isSafeInteger(until) && from >= 0 && until > from ? { from, until } : null;
};

/** Is this exactly the plain credential the row would build for this person? A name is taken from the document and is
 *  part of what is rebuilt; whether it is THE name the evidence was about is checked where the evidence is held. */
function matchesPlain(row: PlainRow, vc: Record<string, unknown>, expected: EstateCredentialExpectation, pinned?: EstateCredentialPinned): boolean {
  try {
    const at = emailInterval(vc);
    const id = typeof vc.id === 'string' && vc.id.startsWith('urn:uuid:') ? vc.id.slice(9) : '';
    if (!at || at.until - at.from !== row.names.lifetimeSeconds || 'proof' in vc) return false;
    if (pinned && (pinned.definition.id !== row.names.typeId || pinned.definition.openBadge)) return false;
    const name = (vc.credentialSubject as { name?: unknown } | undefined)?.name;
    const exact = buildPlain(row, { ...expected, estateName: '', id, from: at.from, credentialStatus: vc.credentialStatus as EstateCredentialInput['credentialStatus'],
      ...(typeof name === 'string' ? { name } : {}) }, pinned);
    return credentialDigestOf(exact) === credentialDigestOf(vc);
  } catch { return false; }
}

/**
 * THE MAILBOX RULE (`mailbox-challenge-v1`, spec 465 §6.3 rules 2 and 3). The order carries a
 * `MailboxChallengeReceiptV1` compact JWS. It is accepted only when this layer's own verifier says it is the estate's
 * receipt for THIS agent at this Home, the code was checked within five minutes of the issuer's first observation and
 * of now, and its `jti` has been spent for no other issuance. No receipt, no verifier or no ledger is a refusal.
 */
const emailEvidence: EstateEvidenceCheck = async (order, ports) => {
  try {
    const e = order?.evidence as { kind?: unknown; receipt?: unknown } | null;
    if (!orderOk(order) || !e || typeof e !== 'object' || e.kind !== emailNames.evidenceKind || !isReceiptJws(e.receipt)) return refuse('mailbox_receipt_missing');
    const m = ports.mailbox;
    if (!m?.verifyMailboxReceipt) return refuse('mailbox_verifier_absent');
    if (!m.receipts) return refuse('mailbox_ledger_absent');
    const now = ports.now();
    if (!Number.isSafeInteger(now) || now <= 0) return refuse('mailbox_check_failed');
    const seen = await m.verifyMailboxReceipt(e.receipt, { estate: order.estate, origin: m.origin, audience: m.audience,
      agent: memberAccount(order.chainId, order.member), now });
    if (!seen || seen.ok !== true) return refuse('mailbox_receipt_' + word((seen as { reason?: unknown } | null)?.reason));
    const { checkedAt, jti, addressCommitment } = seen;
    if (!Number.isSafeInteger(checkedAt) || checkedAt <= 0 || typeof jti !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(jti) ||
        typeof addressCommitment !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(addressCommitment)) return refuse('mailbox_receipt_malformed');
    // A moment, not a standing fact: the credential starts at the issuer's first observation, which must fall inside
    // the receipt's five minutes, and every later check must too.
    if (checkedAt - MAILBOX_SKEW_SECONDS > order.observedAt || order.observedAt - checkedAt >= MAILBOX_EVIDENCE_SECONDS ||
        now >= checkedAt + MAILBOX_EVIDENCE_SECONDS) return refuse('mailbox_receipt_expired');
    return await m.receipts.claim(jti, order.operation, checkedAt + MAILBOX_EVIDENCE_SECONDS) === true ? true : refuse('mailbox_receipt_reused');
  } catch { return refuse('mailbox_check_failed'); }
};

// ── row: name ──

const nameNames = ESTATE_CREDENTIAL_TYPE_NAMES.name;
/** One label under `.me`, in the registry's own spelling. */
export const isRegisteredName = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.me$/.test(v);

function nameProfile(homeOrigin: string): EstateCredentialProfile {
  const base = origin(homeOrigin) + '/credentials/' + nameNames.resource;
  const terms = homeOrigin + '/credentials/terms/v1';
  const context = Object.fromEntries(['holder', 'credentialProfile', 'definitionDigest', 'policyDigest', 'name']
    .map((term) => [term, terms + '#' + term]));
  const schema = {
    $id: base + '/subject.json', $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object', properties: { name: { type: 'string', pattern: '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.me$' } }, required: ['name'], additionalProperties: false,
  };
  const definition: CredentialTypeDefinitionV1 = {
    id: nameNames.typeId, version: '1', jsonSchema: { uri: schema.$id, digest: credentialDigestOf(schema) },
    issuerKinds: ['service'], disclosure: { alwaysDisclosed: ['name'], selectivelyDisclosable: [] },
  };
  const definitionDigest = credentialDigestOf(definition);
  const policy: CredentialTypePolicyV1 = {
    type: 'CredentialTypePolicyV1', version: '1', definitionDigest,
    subjectKinds: ['person'], issuerKinds: ['service'], assurance: nameNames.assurance,
    requiredEvidence: [nameNames.evidenceKind], maxEvidenceAgeSeconds: 300, maxLifetimeSeconds: nameNames.lifetimeSeconds,
    statusMethods: ['BitstringStatusListEntry'], suites: [VC_JWT_TYP],
    requests: [{ purpose: 'peer-verification', selectors: ['name'], maxRetentionSeconds: 0, onwardSharing: false }],
  };
  return { schema, definition, policy, pins: credentialProfileDigests(definition, policy), context };
}
const nameSubject = (input: EstateCredentialInput): Record<string, unknown> => {
  if (!isRegisteredName(input.name)) throw new TypeError('A Name Registered credential states one registered name');
  return { name: input.name };
};

/** THE NAME RULE (`name-owner-now-v1`): the estate's registry names this agent as the owner of this name, and the name
 *  has not expired, read by the layer itself. */
const nameEvidence: EstateEvidenceCheck = async (order, ports) => {
  try {
    const e = order?.evidence as { kind?: unknown; receipt?: unknown } | null;
    if (!orderOk(order) || !e || typeof e !== 'object' || e.kind !== nameNames.evidenceKind || !isRegisteredName(e.receipt)) return refuse('name_evidence_missing');
    if (!ports.ownsName) return refuse('name_reader_absent');
    return await ports.ownsName({ estate: order.estate, chainId: order.chainId, member: order.member }, e.receipt) === true ? true : refuse('name_not_owned');
  } catch { return refuse('name_check_failed'); }
};

// ── the table ───────────────────────────────────────────────────────────────────────────────────────────────────

export const ESTATE_CREDENTIAL_TYPES: Readonly<Record<EstateCredentialTypeKey, EstateCredentialTypeRow>> = Object.freeze({
  member: Object.freeze({
    ...memberNames, profile: memberProfile,
    subject: (input: EstateCredentialInput) => buildEstateMembership(input).credentialSubject as Record<string, unknown>,
    build: (input: EstateCredentialInput) => buildEstateMembership(input) as unknown as Record<string, unknown>,
    matches: (vc: Record<string, unknown>, expected: EstateCredentialExpectation, pinned?: EstateCredentialPinned) => {
      try {
        const own = pinned ? null : memberProfile(expected.homeOrigin);
        const definition = pinned?.definition ?? own!.definition, policyDigest = pinned?.policyDigest ?? own!.pins.policyDigest;
        return vc.iss === expected.issuerDid && matchesOpenBadge(vc, definition, policyDigest, memberDid(expected.chainId, expected.member));
      } catch { return false; }
    },
    interval: (vc: Record<string, unknown>) => {
      const { nbf, exp } = vc as { nbf?: unknown; exp?: unknown };
      return Number.isSafeInteger(nbf) && Number.isSafeInteger(exp) ? { from: nbf as number, until: exp as number } : null;
    },
    evidence: memberEvidence,
  }),
  email: Object.freeze({
    ...emailNames, profile: emailProfile, subject: emailSubject, build: (input: EstateCredentialInput) => buildPlain(emailRow, input),
    matches: (vc: Record<string, unknown>, expected: EstateCredentialExpectation, pinned?: EstateCredentialPinned) => matchesPlain(emailRow, vc, expected, pinned),
    interval: emailInterval, evidence: emailEvidence,
  }),
  name: Object.freeze({
    ...nameNames, profile: nameProfile, subject: nameSubject, build: (input: EstateCredentialInput) => buildPlain(nameRow, input),
    matches: (vc: Record<string, unknown>, expected: EstateCredentialExpectation, pinned?: EstateCredentialPinned) => matchesPlain(nameRow, vc, expected, pinned),
    interval: emailInterval, evidence: nameEvidence,
  }),
});

export const isReservedReceipt = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 12000 && /^[a-zA-Z0-9_-]+$/.test(v);
const reservedProfile = (homeOrigin: string): EstateCredentialProfile => {
  if (!PERSON_HOMES.some(h => h.iss === homeOrigin)) throw Error('reserved_member_scope');
  const original = memberProfile(homeOrigin);
  const policy = { ...original.policy, assurance: 'estate-reserved-control', requiredEvidence: ['reserved-session'],
    requests: original.policy.requests.filter(r => r.purpose === 'peer-verification') };
  return { ...original, policy, pins: credentialProfileDigests(original.definition, policy) };
};
const reservedRow: EstateCredentialTypeRow = Object.freeze({
  ...ESTATE_CREDENTIAL_TYPES.member, key: 'reserved', profile: reservedProfile,
  holderRecord: 'credential.membership:reserved', holderFlag: 'reservedMembership',
  holderRecordType: 'ap.home-reserved-membership.v2', ruleId: 'reserved-control-v2',
  assurance: 'estate-reserved-control', evidenceKind: 'reserved-session', resource: 'EstateMembership/2',
  build: (i: EstateCredentialInput) => memberBadge(i, reservedProfile(i.homeOrigin)) as unknown as Record<string, unknown>,
  matches(vc: Record<string,unknown>, expected: EstateCredentialExpectation, pinned?: EstateCredentialPinned) {
    const { definition, pins } = reservedProfile(expected.homeOrigin);
    if (pinned && (credentialDigestOf(pinned.definition) !== pins.definitionDigest || pinned.policyDigest !== pins.policyDigest)) return false;
    return ESTATE_CREDENTIAL_TYPES.member.matches(vc, expected, { definition, policyDigest: pins.policyDigest });
  },
  async evidence(order: EstateEvidenceOrder, ports: EstateEvidencePorts) {
    try {
      const evidence = order.evidence as Partial<{ kind: string; receipt: unknown }>;
      if (orderOk(order) && evidence?.kind === 'reserved-session' && isReservedReceipt(evidence.receipt) &&
          await ports.reserved?.(order) === true) return true as const;
    } catch { /* The reserved policy has no fallback. */ }
    return refuse('reserved_control_unverified');
  },
});
export const estateCredentialType = (key: EstateIssuanceKey): EstateCredentialTypeRow => {
  if (key === 'reserved') return reservedRow;
  if (!Object.hasOwn(ESTATE_CREDENTIAL_TYPES, key)) throw new TypeError('The estate does not issue that credential type');
  return ESTATE_CREDENTIAL_TYPES[key];
};
/** The row an issuance order or an authority facet names by its type id; null for anything the estate does not issue. */
export const estateCredentialTypeById = (typeId: unknown, profile?: 'reserved'): EstateCredentialTypeRow | null => {
  if (profile !== undefined) return profile === 'reserved' && typeId === memberNames.typeId ? reservedRow : null;
  const key = estateCredentialTypeKeyOf(typeId);
  return key ? ESTATE_CREDENTIAL_TYPES[key] : null;
};
/** Every row there is: for finding the row of a type somebody named. What ONE estate issues is `estateCredentialRowsAt`. */
export const ESTATE_CREDENTIAL_ROWS: readonly EstateCredentialTypeRow[] = Object.freeze(ESTATE_CREDENTIAL_TYPE_KEYS.map((k) => ESTATE_CREDENTIAL_TYPES[k]));
/** The rows the estate of this Home issues. Its facet, approval, pins and published documents are made from these. */
export const estateCredentialRowsAt = (homeOrigin: string): readonly EstateCredentialTypeRow[] => estateCredentialKeysAt(homeOrigin).map((k) => ESTATE_CREDENTIAL_TYPES[k]);

/** The evidence an issuance of this row carries, from what the caller holds. Null when the caller holds none. */
export function estateEvidenceFor(row: Pick<EstateCredentialTypeNames, 'evidenceKind'>, held: { custody?: MembershipCustody; receipt?: string }): EstateEvidence | null {
  if (row.evidenceKind === 'reserved-session') return isReservedReceipt(held.receipt) ? { kind:'reserved-session', receipt:held.receipt } : null;
  if (row.evidenceKind === 'custody-session') return held.custody ? { kind: 'custody-session', custody: held.custody } : null;
  if (row.evidenceKind === 'mailbox-challenge') return isReceiptJws(held.receipt) ? { kind: 'mailbox-challenge', receipt: held.receipt } : null;
  if (row.evidenceKind === 'name-ownership') return isRegisteredName(held.receipt) ? { kind: 'name-ownership', receipt: held.receipt } : null;
  return null;
}
