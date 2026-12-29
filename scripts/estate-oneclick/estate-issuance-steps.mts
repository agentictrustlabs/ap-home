// THE ESTATE'S ISSUANCE CHAIN, the plans (Ring 0 spec 465 §6.2.3; docs/runbooks/connect-credential-acts.md "Where
// each signature is made"). Pure: every function takes values and returns what a step would write, stage or print.
// Nothing here reads a file, opens a socket, runs a command or holds a secret. run.mts binds each plan to its tools.
//
// Named steps (`run.mts --only <step>`), none in the one-click list:
//
//   issuance-approver   key A (secp256k1) and its one caller in the estate's tenant of the SHARED key service
//   issuance-standing   the standing wire S from the issuer agent to A, approved on chain by one operation
//   mailbox-challenge   the mailbox challenge Worker, its receipt key, and the pins of that key on every consumer
//   issuance-workers    the approver Worker and the authority Worker, and the runtime's binding to the authority
//   types-export        prints the accreditation ceremony's `types.json`
//   issuer-pins         prints the operator host's `authority.json` and `publication.json` blocks
//
// WHAT IS PUBLIC AND WHERE IT IS KEPT. `estates/<id>.issuance.json` (`EstateIssuanceRecord`): key A's id and address,
// the issuer actor, the callers' validity window, S, and the mailbox receipt key's public half. Every token is in the
// estate's custody file or a Worker secret; a plan carries digests only.
import { bareBlock } from './estate-membership.mts';
import { estateIssuerCredentialTypes, estateIssuerKeyId } from '../../apps/shared/src/estate-issuer-names.ts';
import type { OperatorIssuerPins, StatusKeyPin } from './estate-issuer-steps.mts';

export const ESTATE_ISSUANCE_STEPS = ['issuance-approver', 'issuance-standing', 'reserved-standing', 'mailbox-challenge', 'issuance-workers', 'types-export', 'issuer-pins'] as const;
export type EstateIssuanceStep = (typeof ESTATE_ISSUANCE_STEPS)[number];

/** What each step reads and changes outside this checkout. Printed before the step runs, in a dry run too. */
export const ESTATE_ISSUANCE_STEP_EFFECTS: Record<EstateIssuanceStep, { reads: string; changes: string }> = {
  'issuance-approver': { reads: 'the estate\'s tenant in the shared key service (one status read)',
    changes: 'when missing: ONE secp256k1 key `<id>-issuance-approver` (purpose `issuance-approver:<id>`) and ONE caller `<id>-issuance-approver` allowed that purpose and `EIP712` only, in the estate\'s tenant of the shared key service (creating the key opens the key service\'s temporary egress, then closes it). It mints the caller\'s token into the estate\'s custody file and writes the key id and address to estates/<id>.issuance.json. Nothing on the chain, no Worker.' },
  'issuance-standing': { reads: 'the issuer agent\'s custody epoch and the approved-digest registry on the town chain',
    changes: 'when there is no standing wire, or the one kept has 7 days or less left: estates/<id>.issuance.json gets the new wire, and ONE operation from the issuer agent on the town chain (`approveDigest`, sponsored by the town\'s paymaster, signed through the key service). Otherwise nothing.' },
  'reserved-standing': { reads: 'the approver Worker\'s settings and the approved-digest registry on the town chain',
    changes: 'only for a Home listed in apps/shared/src/person-access.ts: ONE operation from the issuer agent (`approveDigest`) for the public grant in estates/<id>.reserved-standing.json, unless it is approved already. The file comes from scripts/plan-reserved-member.mts and is never made here.' },
  'mailbox-challenge': { reads: 'the estate\'s generated Worker settings',
    changes: 'when the receipt key is not recorded: a P-256 key made here and kept only as the Worker\'s secret, with a commitment key; its public half goes to estates/<id>.issuance.json. Then the Worker `<id>-mailbox-challenge` (settings file, secrets, deploy); `MAILBOX_RECEIPT_*` on this estate\'s vault and runtime and one deploy of each; the declaration\'s Home release variable `ESTATE_EMAIL_CREDENTIAL = true` unless it is already declared; the Home\'s `MAILBOX_CHALLENGE` binding, `MAILBOX_RECEIPT_*` and `ESTATE_EMAIL_CREDENTIAL` settings and one Home deploy. Nothing on the chain, nothing in a key service.' },
  'issuance-workers': { reads: 'estates/<id>.issuance.json, optional reserved standing, the estate\'s generated Worker settings, the operator\'s public pins',
    changes: 'two settings files and two Workers, `<id>-issuance-approver` then `<id>-issuance-authority` (secrets from the custody file, one deploy each); two read tokens in the town\'s chain gateway, one per Worker; the runtime\'s `ESTATE_CREDENTIAL_EVIDENCE` binding, its `CREDENTIAL_EVIDENCE` secret when it holds none, and one runtime deploy. Tokens are minted here into the custody file. Nothing on the chain, nothing in a key service.' },
  'types-export': { reads: 'the estate\'s declared Home origin', changes: 'nothing. It prints types.json.' },
  'issuer-pins': { reads: 'the estate\'s settings, estates/<id>.issuance.json, the operator\'s public pins and the custody file\'s token digests', changes: 'nothing. It prints the operator host\'s configuration blocks.' },
};

const ADDRESS = /^0x(?!0{40}$)[0-9a-f]{40}$/;
const HEX32 = /^0x(?!0{64}$)[0-9a-f]{64}$/;
const SHA = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ID = /^[a-z][a-z0-9-]{1,30}$/;
const SERVICE = /^[a-z0-9-]{1,63}$/;
function need(ok: unknown, why: string): asserts ok { if (!ok) throw Error(why); }
const httpsOrigin = (u: unknown): u is string => { try { return typeof u === 'string' && u.startsWith('https://') && new URL(u).origin === u; } catch { return false; } };
type Jwk = { kty: 'EC'; crv: 'P-256'; x: string; y: string };
const point = (j: unknown): j is Jwk => !!j && typeof j === 'object' && Object.keys(j).sort().join() === 'crv,kty,x,y' && (j as Jwk).kty === 'EC' && (j as Jwk).crv === 'P-256' &&
  [(j as Jwk).x, (j as Jwk).y].every((c) => typeof c === 'string' && /^[\w-]{43}$/.test(c));

// ── the Worker names ──────────────────────────────────────────────────────────────────────────────────────

export const issuanceWorkerNames = (estate: string) => {
  need(ID.test(estate), 'invalid estate id');
  return { approver: `${estate}-issuance-approver`, authority: `${estate}-issuance-authority`, mailbox: `${estate}-mailbox-challenge`, mailboxGateway: `${estate}-mailbox-gateway` } as const;
};
/** The generated settings file of each Worker, beside the templates it is made from. */
export const issuanceWorkerFiles = (estate: string) => {
  const n = issuanceWorkerNames(estate);
  return { approver: `apps/agent-runtime/wrangler.${n.approver}.toml`, authority: `apps/agent-runtime/wrangler.${n.authority}.toml`, mailbox: `apps/agent-runtime/wrangler.${n.mailbox}.toml`, mailboxGateway: `apps/agent-runtime/wrangler.${n.mailboxGateway}.toml` } as const;
};
/** The custody file's entries these steps mint. Names only. */
export const ISSUANCE_CUSTODY = {
  approverKms: 'AKCS_APPROVER_TOKEN',            // approver Worker → key A at the shared key service
  evidenceIssuer: 'ESTATE_EVIDENCE_ISSUER_TOKEN', // runtime → authority Worker (inside the runtime's CREDENTIAL_EVIDENCE)
  approver: 'ESTATE_APPROVER_TOKEN',              // authority Worker → approver Worker
  host: 'ESTATE_APPROVER_HOST_TOKEN',             // approver Worker → the issuer host in the vault
  station: 'ESTATE_STATION_ISSUE_TOKEN',          // authority Worker → the estate station's authority (operator's host)
  approverRpc: 'ISSUANCE_APPROVER_RPC_URL',       // the approver Worker's own chain reader
  authorityRpc: 'ISSUANCE_AUTHORITY_RPC_URL',     // the authority Worker's own chain reader
  mailboxGateway: 'MAILBOX_CHALLENGE_TOKEN',       // a Home outside Cloudflare → its mailbox gateway
} as const;

// ── the public record ─────────────────────────────────────────────────────────────────────────────────────

export interface EstateIssuanceRecord {
  type: 'ap.estate-issuance.v1';
  estate: string;
  /** Key A in the estate's tenant of the shared key service. */
  approver?: { keyId: string; address: string; keyName: string; purpose: string; caller: string };
  /** The window the Workers' caller entries are valid for, Unix seconds. Set once, when the first token is minted. */
  callers?: { validFrom: number; expiresAt: number };
  /** S, exactly as the approver Worker holds it (`ISSUANCE_STANDING`), and what was read from it. */
  standing?: { wire: Record<string, unknown>; standingHash: string; approver: string; validUntil: number };
  /** The mailbox challenge's receipt key (public half) and the audience every consumer pins. */
  mailbox?: { publicKeyJwk: Jwk; audience: string; signer: 'worker-key' };
  /** The estate's signer Worker (estate-direct-signing.mts), once `issuance-signer` installed it: the tenant at the
   *  shared key service and its callers there. Installing it moves nothing. */
  signer?: { worker: string; tenantId: string; callers: Record<string, string>; release: string };
  /** WHICH ARRANGEMENT signs for this estate. Absent: the estate station on the operator's host. `direct`: the
   *  signer Worker. Written only by `signing-route`; every step that stages a binding reads it. */
  signing?: 'direct';
  /** Account-only Email Verified is installed (docs/runbooks/account-only-email.md): the signer Worker is given the
   *  binding to the runtime's key entrypoint. Its approval, residents and tokens are never in this public record. */
  accountEmail?: true;
}
export const issuanceRecordFile = (estate: string) => { need(ID.test(estate), 'invalid estate id'); return `estates/${estate}.issuance.json`; };
export function parseIssuanceRecord(text: string | undefined, estate: string): EstateIssuanceRecord {
  if (text === undefined) return { type: 'ap.estate-issuance.v1', estate };
  let r: EstateIssuanceRecord;
  try { r = JSON.parse(text) as EstateIssuanceRecord; } catch { throw Error('the issuance record is not JSON'); }
  need(r?.type === 'ap.estate-issuance.v1' && r.estate === estate && Object.keys(r).every((k) => ['type', 'estate', 'approver', 'callers', 'standing', 'mailbox', 'signer', 'signing', 'accountEmail'].includes(k)), 'the issuance record is for another estate or of another shape');
  need(!r.approver || (UUID.test(r.approver.keyId) && ADDRESS.test(r.approver.address)), 'the issuance record\'s approver is malformed');
  need(!r.callers || (Number.isSafeInteger(r.callers.validFrom) && Number.isSafeInteger(r.callers.expiresAt) && r.callers.validFrom < r.callers.expiresAt), 'the issuance record\'s caller window is malformed');
  need(!r.standing || (HEX32.test(r.standing.standingHash) && ADDRESS.test(r.standing.approver) && Number.isSafeInteger(r.standing.validUntil) && !!r.standing.wire), 'the issuance record\'s standing wire is malformed');
  need(!r.mailbox || (point(r.mailbox.publicKeyJwk) && !!r.mailbox.audience && r.mailbox.signer === 'worker-key'), 'the issuance record\'s mailbox pins are malformed');
  need(!r.signer || (SERVICE.test(r.signer.worker) && /^[a-z][a-z0-9-]{1,62}$/.test(r.signer.tenantId) && UUID.test(r.signer.release) && !!r.signer.callers &&
    Object.values(r.signer.callers).every((c) => /^[a-z][a-z0-9-]{1,40}$/.test(c))), 'the issuance record\'s signer is malformed');
  need(r.accountEmail === undefined || (r.accountEmail === true && r.signing === 'direct'), 'account-only email needs the estate\'s signer Worker');
  need(r.signing === undefined || (r.signing === 'direct' && !!r.signer), 'the issuance record names an arrangement this build does not know, or direct with no signer installed');
  need(!/"d"\s*:|Bearer |eyJ[A-Za-z0-9_-]{10,}\./.test(text), 'the issuance record holds something shaped like a secret');
  return r;
}

// ── the issuer over the listener's keys ───────────────────────────────────────────────────────────────────

/**
 * The estate's two issuing keys as the operator made them on the isolated listener (`publication.keys` of the
 * operator's pins): each facet's key id THERE and its public key. An estate declared from these has no issuing key
 * and no `<id>-issuer` caller on the shared key service, and its status mode is `vault` from the first declaration.
 */
export function listenerIssuerKeys(operator: Pick<OperatorIssuerPins, 'publication'>): { keys: Record<'es256-vc-jose' | 'es256-sd-jwt', string>; jwks: Record<'es256-vc-jose' | 'es256-sd-jwt', Jwk> } {
  const k = operator.publication.keys;
  const jwk = (p: StatusKeyPin): Jwk => { need(point(p.publicKeyJwk), 'a listener key is not a P-256 public key'); return { kty: 'EC', crv: 'P-256', x: p.publicKeyJwk.x, y: p.publicKeyJwk.y }; };
  return { keys: { 'es256-vc-jose': k['es256-vc-jose'].akcsKeyId, 'es256-sd-jwt': k['es256-sd-jwt'].akcsKeyId },
    jwks: { 'es256-vc-jose': jwk(k['es256-vc-jose']), 'es256-sd-jwt': jwk(k['es256-sd-jwt']) } };
}

// ── issuance-standing ─────────────────────────────────────────────────────────────────────────────────────

export const STANDING_RENEW_SECONDS = 7 * 24 * 60 * 60;
/** Keep the wire, or make a new one. A kept wire for another approver key or issuer is replaced and said. */
export function standingWork(record: EstateIssuanceRecord, now: number, want: { approver: string; issuer: string;
  /** The type pairs the wire must cover: the estate's own rows. A wire that covers other types is replaced. */
  types?: readonly { credentialTypeDigest: string; policyDigest: string }[] }): { act: 'keep' | 'issue'; why: string } {
  const s = record.standing;
  if (!s) return { act: 'issue', why: 'no standing wire is recorded' };
  const delegator = String((s.wire as { wire?: { delegator?: string } }).wire?.delegator ?? '').toLowerCase();
  if (s.approver.toLowerCase() !== want.approver.toLowerCase()) return { act: 'issue', why: 'the recorded wire names another approver key' };
  if (delegator !== want.issuer.toLowerCase()) return { act: 'issue', why: 'the recorded wire is from another issuer agent' };
  // The wire states its pairs as `definition:policy`, in one JSON list (`requirement.limits.types`).
  const covered = (s.wire as { requirement?: { limits?: { types?: unknown } } }).requirement?.limits?.types;
  if (want.types && JSON.stringify((JSON.parse(String(covered ?? '[]')) as string[]).sort()) !== JSON.stringify(want.types.map((t) => `${t.credentialTypeDigest}:${t.policyDigest}`).sort()))
    return { act: 'issue', why: 'the recorded wire does not cover exactly the credential types this estate issues' };
  const left = s.validUntil - now;
  if (left <= STANDING_RENEW_SECONDS) return { act: 'issue', why: left <= 0 ? 'the recorded wire has expired' : `the recorded wire has ${Math.floor(left / 86_400)} days left` };
  return { act: 'keep', why: `the standing wire runs until ${new Date(s.validUntil * 1000).toISOString()} (${Math.floor(left / 86_400)} days left)` };
}

// ── the configuration every party pins ────────────────────────────────────────────────────────────────────

export interface IssuanceTypeRow { typeId: string; definitionDigest: string; policyDigest: string }
export interface Enforcers { delegationManager: string; digestBinding: string; allowedMethods: string; allowedTargets: string; timestamp: string; value: string }
/** The operator's pins for the issue path (`OperatorIssuerPins.issuance`). */
export interface IssuanceOperatorPins {
  /** The Workers VPC service that reaches the estate station's authority on the operator's host (loopback 8791). */
  vpcServiceId: string;
  /** The isolated listener's `[issuance_evidence]` issuer and audience. The audience is also the one S names. */
  evidence: { issuer: string; audience: string; managed?: { keyUrl: string; clientId: string; publicKeyJwk: Jwk } };
  /** The isolated listener as the station names it. Printed by `issuer-pins`; no Worker uses it. */
  baseUrl?: string;
  /** The issuer actor. Absent: the estate's harness agent. */
  actor?: string;
  /** SHA-256 of an issuer token the runtime ALREADY holds in `CREDENTIAL_EVIDENCE` (an estate with other credential
   *  kinds). Absent, the step mints the token and writes that secret, which it refuses to do over an existing one. */
  issuerCallerSha256?: string;
}

export interface IssuanceFacts {
  estate: string;
  homeOrigin: string;
  chainId: number;
  /** The runtime's `AKCS_TENANT_ID`: the tenant the runtime names in every evidence order. */
  tenantId: string;
  enforcers: Enforcers;
  /** The declared issuer (`ap.estate-issuer.v1`). */
  issuer: { agent?: string; chainId?: number; statusMode?: string; facets?: { suite: string; akcsKeyId?: string; document: { facet: { keyId?: string; credentialTypes?: readonly string[]; publicKeyJwk?: Record<string, unknown> } } }[] } | null | undefined;
  /** The issuer actor: who the runtime's caller entry names, and who each child is delegated to. */
  actor: string;
  /** One per row of the estate's credential type table, with the digests the code checks at issuance. */
  types: readonly IssuanceTypeRow[];
  record: EstateIssuanceRecord;
  /** Set only by withReservedStanding. Separate from the accredited type list and ordinary grant. */
  reserved?: { typeId: string; policyDigest: string; standing: { standingHash: string; approver: string }; wire: string };
  evidence: { issuer: string; audience: string };
  /** SHA-256 (hex) of the runtime's issuer token for the authority. */
  issuerCallerSha256: string;
}

const lower = (a: unknown) => String(a ?? '').toLowerCase();
function joseOf(f: IssuanceFacts) {
  const agent = lower(f.issuer?.agent);
  const jose = f.issuer?.facets?.find((x) => x.suite === 'es256-vc-jose');
  need(ADDRESS.test(agent) && f.issuer!.chainId === f.chainId && jose?.akcsKeyId && jose.document.facet.keyId === estateIssuerKeyId(f.estate, 'es256-vc-jose') && point(jose.document.facet.publicKeyJwk),
    'the issuer is not declared yet: run the issuer step first');
  const want = estateIssuerCredentialTypes(f.homeOrigin)['es256-vc-jose'], have = jose!.document.facet.credentialTypes ?? [];
  need(have.length === want.length && want.every((t, i) => have[i] === t), 'the issuer\'s vc+jwt facet does not name every credential type: run issuer-types first');
  return { agent, keyId: jose!.document.facet.keyId!, akcsKeyId: jose!.akcsKeyId!, publicKeyJwk: jose!.document.facet.publicKeyJwk as unknown as Jwk };
}
function checked(f: IssuanceFacts) {
  need(ID.test(f.estate) && httpsOrigin(f.homeOrigin) && Number.isSafeInteger(f.chainId) && f.chainId > 0 && /^[a-z][a-z0-9-]{1,62}$/.test(f.tenantId), 'invalid estate facts');
  const enforcers = Object.fromEntries((['delegationManager', 'digestBinding', 'allowedMethods', 'allowedTargets', 'timestamp', 'value'] as const).map((k) => [k, lower(f.enforcers?.[k])])) as unknown as Enforcers;
  need(Object.values(enforcers).every((a) => ADDRESS.test(a)), 'the estate\'s runtime settings lack DELEGATION_MANAGER or an enforcer address (DIGEST_BINDING_, ALLOWED_METHODS_, ALLOWED_TARGETS_, TIMESTAMP_, VALUE_ENFORCER)');
  const jose = joseOf(f);
  const actor = lower(f.actor);
  need(ADDRESS.test(actor), 'no issuer actor: the estate declares no harness agent and the operator pins name none (issuance.actor)');
  const standing = f.record.standing, approver = f.record.approver;
  need(approver, 'key A is not recorded: run issuance-approver first');
  need(standing && lower(standing.approver) === lower(approver.address), 'no standing wire for key A is recorded: run issuance-standing first');
  need(new Set([jose.agent, actor, lower(approver.address)]).size === 3, 'the issuer agent, the issuer actor and the approver key must be three addresses');
  need(f.types.length >= 1 && f.types.every((t) => !!t.typeId && HEX32.test(t.definitionDigest) && HEX32.test(t.policyDigest)) && new Set(f.types.map((t) => t.typeId)).size === f.types.length, 'the credential type rows are malformed');
  need(httpsOrigin(f.evidence?.issuer) && /^[A-Za-z0-9._:-]{1,160}$/.test(f.evidence.audience), 'the operator\'s pins lack the issuance evidence issuer and audience (issuance.evidence)');
  need(f.record.callers, 'no caller window is recorded: run issuance-workers (it sets one when it mints the first token)');
  need(SHA.test(f.issuerCallerSha256), 'no issuer caller digest');
  const pins = { standingHash: standing.standingHash, approver: lower(standing.approver) };
  const badge = (t: IssuanceTypeRow) => ({ estate: f.estate, homeOrigin: f.homeOrigin, definitionDigest: t.definitionDigest, policyDigest: t.policyDigest, publicKeyJwk: jose.publicKeyJwk });
  return { enforcers, jose, actor, pins, badge, callers: f.record.callers };
}

/** Append only the separately approved sibling of the existing member row.
 * The authority has a standing on each row. The signer has a default standing
 * above the table, with an explicit override only for this additional row. */
function withReservedRow<T extends { credentialType: string; badge: { policyDigest: string } }>(
  rows: T[], grant: IssuanceFacts['reserved'],
) {
  if (!grant) return rows;
  const member = rows.find(row => row.credentialType === grant.typeId);
  need(member, 'the reserved grant must match a member row');
  return [...rows, { ...member, profile: 'reserved' as const, badge: { ...member.badge, policyDigest: grant.policyDigest }, standing: grant.standing }];
}

/** `AUTHORITY_CONFIG` (apps/agent-runtime/src/evidence/authority.ts `authorityConfig`): one value, given to the
 *  authority Worker and the approver Worker alike. */
export function authorityConfigOf(f: IssuanceFacts) {
  const c = checked(f);
  return {
    tenantId: f.tenantId, chainId: f.chainId, issuer: f.evidence.issuer, audience: f.evidence.audience, enforcers: c.enforcers,
    facets: withReservedRow(f.types.map((t) => ({ kind: 'estate-membership' as const, actor: c.actor, subject: c.jose.agent, keyId: c.jose.keyId, akcsKeyId: c.jose.akcsKeyId,
      credentialType: t.typeId, badge: c.badge(t), standing: c.pins })), f.reserved),
    callers: [{ role: 'issuer' as const, actor: c.actor, tokenHash: '0x' + f.issuerCallerSha256, validFrom: c.callers.validFrom, expiresAt: c.callers.expiresAt }],
  };
}

/**
 * A caller's window as the operator host's two processes read it (`callers.json`, `publication-callers.json`):
 * MILLISECONDS, compared with `Date.now()` (estate-server.ts `lease`, estate-publication-server.ts). The record and
 * the Workers' caller entries (`AUTHORITY_CONFIG.callers`, `APPROVER_CALLER`) keep Unix seconds. An entry printed in
 * seconds parses on the host and is refused on every call as long expired.
 */
export const stationCallerWindow = (callers: { validFrom: number; expiresAt: number }) => {
  need(Number.isSafeInteger(callers.validFrom) && Number.isSafeInteger(callers.expiresAt) && callers.validFrom > 0 && callers.validFrom < callers.expiresAt && callers.expiresAt < 1e11, 'the callers\' window is in Unix seconds');
  return { validFrom: callers.validFrom * 1000, expiresAt: callers.expiresAt * 1000 };
};

/**
 * `authority.json` on the operator's host (apps/agent-runtime/src/evidence/estate-server.ts): the whole `pins` block
 * (`estateEvidencePins`), the `chain` block when the town's finality address is pinned, and this estate's entry for
 * `callers.json`. `placeholders` names what the operator's pins did not carry: those values are the operator's.
 */
export function stationAuthorityOf(f: IssuanceFacts, operator: { issuance: IssuanceOperatorPins; townFinalityUrl?: string; townEpoch?: string }, stationCallerSha256: string | undefined) {
  const c = checked(f);
  const placeholders: string[] = [];
  const hole = (path: string, what: string) => { placeholders.push(path); return `<${what}>`; };
  const pins = {
    baseUrl: operator.issuance.baseUrl ?? hole('pins.baseUrl', 'the isolated listener, as the station names it'),
    estate: f.estate, chainId: f.chainId, subject: c.jose.agent, actor: c.actor, keyId: c.jose.keyId, enforcers: c.enforcers,
    types: withReservedRow(f.types.map((t) => ({ credentialType: t.typeId, akcsKeyId: c.jose.akcsKeyId, badge: c.badge(t) })), f.reserved),
    standing: c.pins,
    ...(f.record.mailbox ? { mailbox: { publicKeyJwk: f.record.mailbox.publicKeyJwk, audience: f.record.mailbox.audience } } : {}),
    evidence: { issuer: f.evidence.issuer, audience: f.evidence.audience,
      managed: operator.issuance.evidence.managed ?? hole('pins.evidence.managed', 'the managed evidence key: keyUrl, clientId, publicKeyJwk') },
  };
  return {
    file: '/etc/ap-estate-authority/authority.json',
    authority: { pins, workload: hole('workload', 'the host\'s workload configuration'),
      chain: { finalityUrl: operator.townFinalityUrl ?? hole('chain.finalityUrl', 'the town\'s finality reader, an https origin'), ...(operator.townEpoch ? { epoch: operator.townEpoch } : {}) } },
    caller: stationCallerSha256 ? { role: 'issue' as const, tokenHash: stationCallerSha256, ...stationCallerWindow(c.callers) } : hole('callers.json', 'run issuance-workers: it mints the authority Worker\'s token for the station'),
    placeholders,
  };
}

// ── the three Workers' settings files ─────────────────────────────────────────────────────────────────────

const noSecret = (text: string) => !/"d"\s*:|Bearer |eyJ[A-Za-z0-9_-]{10,}\./.test(text);
/** One `[vars]` line. A JSON value goes in a TOML literal string, so it may hold no single quote and no newline. */
export function tomlVar(key: string, value: string): string {
  need(/^[A-Z][A-Z0-9_]*$/.test(key) && !/[\n\r]/.test(value) && noSecret(value), `${key}: not a public one-line value`);
  if (!value.includes('"') && !value.includes('\\')) return `${key} = "${value}"`;
  need(!value.includes("'"), `${key}: a value with both quote kinds cannot be one TOML line`);
  return `${key} = '${value}'`;
}
export const varsBlock = (vars: Record<string, string>) => Object.entries(vars).map(([k, v]) => tomlVar(k, v)).join('\n');
/** A descriptor town's chain gateway is a workers.dev Worker, often on the estate's own account: a Worker that reads
 *  the chain needs `global_fetch_strictly_public` to reach it (run.mts `publicFetch`). */
export const workerFlags = (publicFetch: boolean) => `compatibility_flags = [${['nodejs_compat', ...(publicFetch ? ['global_fetch_strictly_public'] : [])].map((f) => `"${f}"`).join(', ')}]`;
const mailboxVars = (estate: string, homeOrigin: string, m: EstateIssuanceRecord['mailbox']): Record<string, string> => m
  ? { MAILBOX_RECEIPT_JWK: JSON.stringify(m.publicKeyJwk), MAILBOX_RECEIPT_ESTATE: estate, MAILBOX_RECEIPT_ORIGIN: homeOrigin, MAILBOX_RECEIPT_AUDIENCE: m.audience } : {};
/** The four pins of the mailbox receipt key, as the runtime, the vault, the Home, the approver and the authority read them. */
export const mailboxReceiptVars = (estate: string, homeOrigin: string, record: EstateIssuanceRecord): Record<string, string> => {
  need(record.mailbox, 'no mailbox receipt key is recorded: run mailbox-challenge first');
  return mailboxVars(estate, homeOrigin, record.mailbox);
};
/**
 * The Home's part of the mailbox challenge as a DECLARED CHANGE to a live Home: one service binding and the four
 * pins, in the Cloudflare API form. For an estate whose Home is not rebuilt from the custody file (a live Home whose
 * settings were changed after its build): `ESTATE_MAILBOX_HOME=staged` makes `mailbox-challenge` print this and leave
 * the Home alone, and the operator uploads the Home from its LIVE settings plus exactly this.
 */
export const mailboxHomeDelta = (estate: string, homeOrigin: string, record: EstateIssuanceRecord, declared: Record<string, string> = {}) => ({
  // The switch travels with the binding (`emailCredentialDeclared`): a Home that makes its code at the challenge
  // Worker and does not ask for the estate's Email Verified still offers the federation's, and joins its member too.
  addVars: { ...mailboxReceiptVars(estate, homeOrigin, record), ...(declared.ESTATE_EMAIL_CREDENTIAL === 'true' ? { ESTATE_EMAIL_CREDENTIAL: 'true' } : {}) },
  addBindings: [{ name: 'MAILBOX_CHALLENGE', type: 'service' as const, service: issuanceWorkerNames(estate).mailbox }],
});

/**
 * The Home's release variables once the mailbox challenge is installed: `ESTATE_EMAIL_CREDENTIAL` is `true` unless the
 * declaration already says (an operator's explicit `false` is kept: the estate then issues the member type only).
 * The Home reads the switch at `/connect/estate-credentials`; without it the receipt the sign-in code leaves is never
 * used, the dashboard offers the federation's email credential, and that prompt joins the federation's member
 * credential beside the estate's own. Pure.
 */
export function emailCredentialDeclared(homeVars: Record<string, string> | undefined): { vars: Record<string, string>; changed: boolean } {
  const vars = { ...(homeVars ?? {}) };
  if (vars.ESTATE_EMAIL_CREDENTIAL === 'true' || vars.ESTATE_EMAIL_CREDENTIAL === 'false') return { vars, changed: false };
  return { vars: { ...vars, ESTATE_EMAIL_CREDENTIAL: 'true' }, changed: true };
}

export interface IssuanceWorkerFacts extends IssuanceFacts {
  /** The two templates' text (apps/agent-runtime/wrangler.estate-approver.toml and wrangler.estate-authority.toml). */
  templates: { approver: string; authority: string };
  vault: string;
  runtime: string;
  townFinalityService: string;
  accreditationService: string;
  accreditation: { uid: string; chainId: number; rootDigest: string };
  universalSignatureValidator: string;
  townEpoch: string;
  akcs: { baseUrl: string; tenantId: string; protectionLevels?: string };
  /** SHA-256 (hex) of the authority Worker's token for the approver Worker. */
  approverCallerSha256: string;
  /** The VPC service of the estate station's authority. Required unless the estate is on the direct arrangement. */
  vpcServiceId?: string;
  /** The estate's signer Worker, when the estate's record says `signing: direct`. Then no VPC service is bound. */
  signerService?: string;
  publicFetch: boolean;
}

/**
 * The approver Worker's and the authority Worker's settings files, whole, from the templates. Public values only:
 * the secrets each needs are named in `secrets` and set from the custody file by the step.
 */
export function issuanceWorkerConfigs(f: IssuanceWorkerFacts) {
  const names = issuanceWorkerNames(f.estate);
  const config = authorityConfigOf(f);
  need([f.vault, f.runtime, f.townFinalityService, f.accreditationService].every((n) => SERVICE.test(n)) &&
    new Set([f.vault, f.runtime, f.townFinalityService, f.accreditationService, names.approver, names.authority]).size === 6, 'the Worker names must be distinct');
  need(HEX32.test(f.accreditation?.uid) && HEX32.test(f.accreditation.rootDigest) && Number.isSafeInteger(f.accreditation.chainId) && f.accreditation.chainId > 0, 'the accreditation pins are malformed');
  need(ADDRESS.test(lower(f.universalSignatureValidator)), 'the estate\'s runtime settings lack UNIVERSAL_SIGNATURE_VALIDATOR');
  need(!!f.townEpoch && f.townEpoch.length <= 128, 'no town epoch');
  need(httpsOrigin(f.akcs?.baseUrl) && !!f.akcs.tenantId, 'the estate\'s runtime settings lack AKCS_BASE_URL or AKCS_TENANT_ID');
  need(SHA.test(f.approverCallerSha256) && f.approverCallerSha256 !== f.issuerCallerSha256, 'the approver token and the issuer token must be two tokens');
  need((f.record.signing === 'direct') === (f.signerService !== undefined), 'the estate\'s record and the staged signer disagree about the arrangement');
  need(f.signerService !== undefined ? SERVICE.test(f.signerService) : UUID.test(f.vpcServiceId ?? ''), 'the operator\'s pins lack the VPC service id of the estate station\'s authority (issuance.vpcServiceId)');
  need(f.issuer?.statusMode === 'vault', 'the issuer\'s status mode is not vault: run issuer-host first');
  const authorityConfig = JSON.stringify(config);
  const mailbox = mailboxVars(f.estate, f.homeOrigin, f.record.mailbox);
  const header = (name: string, what: string) => `# GENERATED by scripts/estate-oneclick/run.mts --only issuance-workers for ${f.estate}. Do not edit: run the step again.\n# ${what}\n`;
  const fill = (template: string, replace: Record<string, string>, vars: Record<string, string>) => {
    let t = template.split('\n').filter((l) => !l.startsWith('#')).join('\n').replace(/^compatibility_flags = .*$/m, workerFlags(f.publicFetch));
    for (const [from, to] of Object.entries(replace)) { need(t.includes(from), `the template no longer names ${from}`); t = t.split(from).join(to); }
    need(!/replace-|00000000-0000-0000-0000-000000000000/.test(t), 'the template names something this step does not fill');
    const block = varsBlock(vars);
    // `[vars]` goes before the first table of bindings: the authority's template already opens one.
    t = /^\[vars\]$/m.test(t) ? t.replace(/^\[vars\]$/m, `[vars]\n${block}`) : t.replace(/^\[\[services\]\]$/m, `[vars]\n${block}\n\n[[services]]`);
    return t.replace(/\n{3,}/g, '\n\n').trim() + '\n';
  };
  const approver = header(names.approver, 'The estate\'s issuance approver: src/evidence/estate-approver-worker.ts. Private: no route, no workers.dev host.') + fill(f.templates.approver,
    { 'replace-estate-approver': names.approver, 'replace-estate-vault': f.vault, 'replace-town-accreditation': f.accreditationService, 'replace-town-finality': f.townFinalityService },
    { AUTHORITY_CONFIG: authorityConfig,
      APPROVER_CALLER: JSON.stringify({ tokenHash: '0x' + f.approverCallerSha256, validFrom: f.record.callers!.validFrom, expiresAt: f.record.callers!.expiresAt }),
      ...(f.reserved ? { ISSUANCE_RESERVED_STANDING: f.reserved.wire } : {}),
      ISSUANCE_STANDING: JSON.stringify(f.record.standing!.wire), ISSUER: JSON.stringify(f.issuer),
      ACCREDITATION: JSON.stringify({ uid: f.accreditation.uid, chainId: f.accreditation.chainId, rootDigest: f.accreditation.rootDigest }),
      UNIVERSAL_SIGNATURE_VALIDATOR: f.universalSignatureValidator, TOWN_EPOCH: f.townEpoch,
      AKCS_BASE_URL: f.akcs.baseUrl, AKCS_TENANT_ID: f.akcs.tenantId, AKCS_APPROVER_KEY_ID: f.record.approver!.keyId,
      ...(f.akcs.protectionLevels ? { AKCS_ACCEPTED_PROTECTION_LEVELS: f.akcs.protectionLevels } : {}), ...mailbox });
  // The template is the station's. On the direct arrangement its one VPC binding becomes the signer's service binding.
  const stationId = f.vpcServiceId ?? '11111111-1111-4111-8111-111111111111';
  const viaStation = header(names.authority, 'The evidence authority for the estate\'s credential types: src/evidence/estate-authority-worker.ts. Private: no route, no workers.dev host.') + fill(f.templates.authority,
    { 'replace-estate-authority': names.authority, 'replace-estate-approver': names.approver, 'replace-town-finality': f.townFinalityService, 'service_id = "00000000-0000-0000-0000-000000000000"': `service_id = "${stationId}"` },
    { AUTHORITY_CONFIG: authorityConfig, UNIVERSAL_SIGNATURE_VALIDATOR: f.universalSignatureValidator, TOWN_EPOCH: f.townEpoch, ...mailbox });
  const authority = f.signerService === undefined ? viaStation : routeAuthorityConfig(viaStation, { direct: f.signerService });
  return {
    names, config,
    approver, authority,
    /** Worker secrets by Worker, as [the Worker's secret name, the custody file's entry]. */
    secrets: {
      approver: [['RPC_URL', ISSUANCE_CUSTODY.approverRpc], ['ESTATE_MEMBERSHIP_HOST_TOKEN', ISSUANCE_CUSTODY.host], ['AKCS_APPROVER_TOKEN', ISSUANCE_CUSTODY.approverKms]],
      authority: [['RPC_URL', ISSUANCE_CUSTODY.authorityRpc], ['APPROVER_TOKEN', ISSUANCE_CUSTODY.approver], ['BROKER_CALLER', ISSUANCE_CUSTODY.station]],
    } as const,
    /** The runtime's binding to the authority, as one section of its estate block. */
    runtimeBinding: { binding: 'ESTATE_CREDENTIAL_EVIDENCE', service: names.authority },
  };
}

export interface MailboxWorkerFacts {
  estate: string; homeOrigin: string; emailFrom: string; brand: string; audience: string; publicKeyJwk: Jwk;
}
/** The mailbox challenge Worker's settings file (apps/agent-runtime README "The mailbox challenge"). Its two secrets
 *  (`MAILBOX_COMMITMENT_KEY`, `MAILBOX_RECEIPT_PRIVATE_JWK`) are made by the step and exist nowhere else. */
export function mailboxWorkerConfig(f: MailboxWorkerFacts): string {
  const name = issuanceWorkerNames(f.estate).mailbox;
  need(httpsOrigin(f.homeOrigin) && /^[^\s@"']+@[a-z0-9.-]+\.[a-z]{2,}$/.test(f.emailFrom) && !!f.brand && !/["'\n\\]/.test(f.brand) && /^[A-Za-z0-9._:/-]{1,256}$/.test(f.audience) && point(f.publicKeyJwk),
    'the mailbox challenge needs a Home origin, a sender address, a brand, an audience and the receipt key\'s public half');
  return [
    `# GENERATED by scripts/estate-oneclick/run.mts --only mailbox-challenge for ${f.estate}. Do not edit: run the step again.`,
    '# The mailbox challenge: src/evidence/mailbox-challenge-worker.ts. Private: no route, no workers.dev host. Only the Home binds it.',
    `name = "${name}"`, 'main = "src/evidence/mailbox-challenge-worker.ts"', 'compatibility_date = "2026-09-01"', workerFlags(false),
    'workers_dev = false', 'preview_urls = false', 'routes = []', '',
    '[vars]', varsBlock({ EMAIL_FROM: f.emailFrom, MAIL_BRAND: f.brand, MAILBOX_ESTATE: f.estate, MAILBOX_ORIGIN: f.homeOrigin, MAILBOX_AUDIENCE: f.audience,
      MAILBOX_RECEIPT_JWK: JSON.stringify(f.publicKeyJwk), MAILBOX_RECEIPT_SIGNER: 'worker-key' }), '',
    '[[send_email]]', 'name = "SEND_EMAIL"', '',
    '[[durable_objects.bindings]]', 'name = "MAILBOX_CHALLENGES"', 'class_name = "MailboxChallengeDO"',
    '[[durable_objects.bindings]]', 'name = "MAILBOX_RECEIPTS"', 'class_name = "MailboxReceiptLedgerDO"',
    '[[migrations]]', 'tag = "v1"', 'new_sqlite_classes = ["MailboxChallengeDO", "MailboxReceiptLedgerDO"]', '',
  ].join('\n');
}
/** The gateway of a Home that is not a Worker: the one public address of the challenge, for that Home's token only. */
export function mailboxGatewayConfig(estate: string, callerSha256: string): string {
  const n = issuanceWorkerNames(estate);
  need(/^[0-9a-f]{64}$/.test(callerSha256), 'the mailbox gateway needs the digest of the Home\'s token');
  return [
    `# GENERATED by scripts/estate-oneclick/run.mts --only mailbox-challenge for ${estate}. Do not edit: run the step again.`,
    '# The mailbox challenge for a Home outside this account: src/evidence/mailbox-gateway.ts. It holds no key and no mail binding.',
    `name = "${n.mailboxGateway}"`, 'main = "src/evidence/mailbox-gateway-worker.ts"', 'compatibility_date = "2026-09-01"', workerFlags(false),
    'workers_dev = true', 'preview_urls = false', '', '[vars]', varsBlock({ CALLER_SHA256: callerSha256 }), '',
    '[[services]]', 'binding = "MAILBOX_CHALLENGE"', `service = "${n.mailbox}"`, '',
  ].join('\n');
}
/** The audience of a mailbox receipt when the operator names none: the estate's own issuance, by name. */
/**
 * MOVE the authority Worker's settings file between the two arrangements: its one binding for the issuing signature
 * (`BROKER_VPC`, the station; or `ESTATE_SIGNER`, the estate's signer Worker) and `BROKER_STATION` with it. The
 * Worker refuses to start an order with both, with neither, or with a word that does not match its binding
 * (email-transport.ts `callBroker`). Its `BROKER_CALLER` token is the same on both: each party pins its digest.
 */
export function routeAuthorityConfig(toml: string, to: { station: string; direct?: undefined } | { direct: string; station?: undefined }): string {
  need(to.direct === undefined ? UUID.test(to.station ?? '') : to.station === undefined && SERVICE.test(to.direct), 'invalid authority route');
  const binding = /^\[\[(?:vpc_services|services)\]\]\nbinding = "(?:BROKER_VPC|ESTATE_SIGNER)"\n(?:service_id|service) = "[^"\n]+"\n/gm;
  const station = /^BROKER_STATION = "(?:estate|estate-direct)"$/gm;
  need((toml.match(binding) ?? []).length === 1 && (toml.match(station) ?? []).length === 1, 'the authority settings do not name exactly one issuing-signature binding and one BROKER_STATION');
  return toml.replace(binding, to.direct === undefined ? `[[vpc_services]]\nbinding = "BROKER_VPC"\nservice_id = "${to.station}"\n` : `[[services]]\nbinding = "ESTATE_SIGNER"\nservice = "${to.direct}"\n`)
    .replace(station, `BROKER_STATION = "${to.direct === undefined ? 'estate' : 'estate-direct'}"`);
}

export const defaultMailboxAudience = (estate: string) => { need(ID.test(estate), 'invalid estate id'); return `urn:ap:estate-issuance:${estate}`; };

/** Add one `[[env.<estate>.services]]` binding to an estate block. Idempotent; one that names another service stops the build. */
export function stageServiceBinding(source: string, estate: string, binding: string, service: string, entrypoint?: string): string {
  need(ID.test(estate) && /^[A-Z][A-Z0-9_]*$/.test(binding) && SERVICE.test(service) && (entrypoint === undefined || /^[A-Za-z][A-Za-z0-9]{1,63}$/.test(entrypoint)), 'invalid service binding');
  const want = `[[env.${estate}.services]]\nbinding = "${binding}"\nservice = "${service}"` + (entrypoint ? `\nentrypoint = "${entrypoint}"` : '');
  const bound = source.split(/(?=^\s*\[{1,2}env\.)/m).filter((s) => s.trimStart().startsWith(`[[env.${estate}.`) && new RegExp(`^\\s*binding\\s*=\\s*['"]${binding}['"]`, 'm').test(s));
  need(bound.length === 0 || (bound.length === 1 && bareBlock(bound[0]!) === want), `the estate already binds ${binding} to something else: remove it, the builder never rewrites a binding`);
  return bound.length ? source : source.trimEnd() + '\n\n' + want + '\n';
}

// ── types-export · issuer-pins ────────────────────────────────────────────────────────────────────────────

/** The accreditation ceremony's `types.json`: one entry per credential type the estate issues, with the definition
 *  digest the approver and the issuer host ask the accreditation walk about at issuance. */
export function typesExport(types: readonly IssuanceTypeRow[]): { credentialType: string; definition: string }[] {
  need(types.length >= 1 && types.every((t) => !!t.typeId && HEX32.test(t.definitionDigest)), 'the credential type rows are malformed');
  return types.map((t) => ({ credentialType: t.typeId, definition: t.definitionDigest }));
}
