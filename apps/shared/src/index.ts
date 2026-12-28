// THE PRODUCT'S OWN RECORD NAMESPACES on the interactions grant — one source for the two apps that mint it.
//
// The grant's CORE is `@agenticprimitives/fabric/interactions` (INTERACTIONS_GRANT_CORE_SCOPES — the platform's
// records). What THIS product appends is its relying apps' namespaces: the Home's enable ceremony and the runtime's
// genesis-folded planes must mean the same records by "the interactions grant", or a resume re-derives a different
// wire than the one that was signed and an enabled-looking organization 409s on its first new-record write. Until
// 2026-09-13 each app kept its own copy and a test across apps pinned them equal; now there is one list and the test
// guards the genesis fold only. Vertical names (uupg, newcity, family, field, cardroom) belong here, in an APP module,
// never in a package (ADR-0021).
import { INTERACTIONS_GRANT_CORE_SCOPES, type RecordScopeSpec } from '@agenticprimitives/fabric/interactions';

/** spec 334 §6 — the org's OWN app-coordination records the org agent may READ (read-only) while it works an
 *  endeavor, so its deliverables are grounded in what the org has actually recorded rather than invented. These
 *  are relying-app record types (the UUPG engagement app), listed here because the interactions grant is minted at
 *  the Home; the coordination plane reads them owner-self through that grant. READ-ONLY and ADDITIVE (same
 *  re-enable precedent as coordination.*): a grant lacking them denies per-record at the vault, surfaced as
 *  "re-enable storage". The private companion (`uupg:attestation-private`) is deliberately EXCLUDED — the agent
 *  reasons over public-tier claims, never the sensitive record. */
export const APP_COORDINATION_READ_SCOPES = [
  'vault:uupg:attestation', 'vault:uupg:attestations', 'vault:uupg:assessed',
  'vault:uupg:coalition', 'vault:uupg:segment-def', 'vault:uupg:org-profile', 'vault:uupg:strategy',
  // The HOTSPOT TRACKER's own record set (same relying-app family, same public tier). Its ✦ Ask turn is grounded
  // in exactly these: the minted people-group identities, the tracked bodies and their delineations, and what was
  // observed happening. Their absence is why that feature answered "no reference facts reached me" for every
  // question — the gather turn asked for `uupg:identity` and `uupg:community` and got `record_scope_denied`.
  'vault:uupg:identity', 'vault:uupg:community', 'vault:uupg:observations',
] as const;

/** The org's OWN app-record NAMESPACE, READ-only. Where APP_COORDINATION_READ_SCOPES enumerates the uupg app's
 *  individual public-claim record types, a relying app whose ontology decomposes ALL of a principal's data into ONE
 *  vault namespace root (newcitycase doc 10 §1: `vault:newcity:*`) grants the org's own agent read over that ROOT —
 *  a namespace WILDCARD, never per-record. The platform therefore never names a single domain record: which records
 *  the agent actually reads is decided by the org's PLAYBOOK at turn time (spec 327 §4b), read owner-self through
 *  this grant. READ-ONLY and ADDITIVE. `vault:family:*` is the skills-app family-office namespace; `vault:field:*`
 *  the field workspace's. */
export const APP_OWN_NAMESPACE_READ_SCOPES = ['vault:newcity:*', 'vault:family:*', 'vault:field:*'] as const;

/** SEEDING scope — the same namespaces, read+WRITE, for provisioning a demo/sandbox org whose vault starts empty,
 *  plus the person's own card-room study records (hands recorded by their own agent, style, reads, the coach's
 *  notes). Deliberately narrow and deliberately separate from the read scope above: the read-only rule exists so an
 *  agent cannot manufacture the evidence it later cites, and it is NOT relaxed here — the write is reachable only
 *  through a STEWARD-GATED op (`channels.assistantSkill.put` → isSteward), never from an agent turn. A production
 *  org should not need this; a shared sandbox has no owner to author records, and an empty vault makes every
 *  grounded answer impossible to demonstrate. */
export const APP_OWN_NAMESPACE_SEED_SCOPES = ['vault:family:*', 'vault:field:*', 'vault:cardroom.*'] as const;

/** Spec 438 §5 — a judgment of a run, stored BESIDE it. ADDITIVE, not required (the household precedent in
 *  interactions-do.ts): a grant issued before this keeps doing everything it did and cannot write an
 *  assessment until re-issued, which is what the evaluator is told. Written through the agent's own grant,
 *  never a caller's; the runtime has already verified the evaluator's signature before it writes. The
 *  canonical home is Ring 0's `interactionsGrantScopes` (fabric); this is the extension that ships today. */
export const APP_ASSESSMENT_SCOPES = ['vault:run.assessment:*'] as const;

/** 2026-10-15 (skills W0/W3 — THE OUTCOME IS STATE) — a DOMAIN RECORD FAMILY: the typed record an instruction skill's run
 *  produces (`ap.domain-record.v1`, class → `<domain>.<kebab-class>`), written by the org agent's DECLARED record effect
 *  into the ASKER's own vault, where the Lab's state check reads it back and validates it against the class's shape.
 *  The same shape as the card-room study records above: a service's output filed in the person's own cabinet. ADDITIVE
 *  (the household precedent): a grant issued before this denies the write `record_scope_denied` until re-issued — found
 *  live, with the answer complete and every class reading absent. A domain whose skills produce records registers its
 *  family HERE and on the runtime's `EFFECT_WRITABLE_RECORDS` (interactions-do.ts); the two lists must agree. */
export const APP_DOMAIN_RECORD_SCOPES = ['vault:cil-commons.*', 'vault:cil-commons:*', 'vault:faith.*'] as const; // both spellings of the rule: the dotted default and the data graph's mapsRecordType form

/** Spec 444 W3 — an organization ISSUES its members' credentials: its issuer facet (which key-service key signs, for which
 *  credential type and claim layout) and what it keeps of each issuance (the digest, never the claims); and a member keeps
 *  the credential she was issued (`credential.anonymous:<digest>`) in her own vault. ADDITIVE, never REQUIRED_SCOPES (that
 *  would stale every grant in the estate): a grant issued before this is refused these records until its steward re-enables. */
export const APP_CREDENTIAL_SCOPES = ['vault:credential.issuer-facet:*', 'vault:credential.issued:*', 'vault:credential.anonymous:*', 'vault:federation.projection-submission:live-credential:*', 'vault:credential.request:*', 'vault:credential.device-key:*',
  // A credential delivered to the holder by its issuer's act (`credential.receive`): the holder's own object verifies it
  // and keeps it. ADDITIVE like the rest of this list: an older grant refuses the write until its steward re-enables.
  'vault:credential.received:*',
  // Spec 462. A single holder-private record. Older grants must explicitly re-enable this scope.
  'vault:credential.federated:home',
  // The estate membership a person holds (spec 462 §3). One holder-private record; older grants re-enable for it.
  'vault:credential.membership:home',
  // Email Verified as the estate observed it (Ring 0 spec 465 §6.3), the second row of the estate's credential type
  // table (./estate-credential-types.ts `holderRecord`). One holder-private record. ADDITIVE and never required: a
  // grant issued before this refuses the record until its person re-enables.
  'vault:credential.estate-email:home'] as const;

/** Spec 442 §4.1 — the pairwise secret her agent derives a per-service pseudonym from. ADDITIVE, like the credential scopes. */
export const APP_IDENTITY_SCOPES = ['vault:identity.pairwise-secret'] as const;

/** The extension both apps append to the core, as the grant builder takes it — the ONE list. */
/** Spec 401 §10 — a person's friendship offers (`friend:<sa>`). Ring 0's core grant names this family from fabric
 *  0.0.0-alpha.39; listed here too so a Home pinned before that still issues it. ADDITIVE: a grant signed before this line
 *  is re-issued by the Home's coverage check (silently on a KMS home, one signature otherwise). */
export const APP_FRIENDSHIP_SCOPES = ['vault:friend:*'] as const;
/** The private network stays in a separate owner record. Existing signed friendship grants keep their original scope. */
export const PERSONAL_NETWORK_RECORD = 'network.personal:saltexchange' as const;
export const APP_NETWORK_SCOPES = [`vault:${PERSONAL_NETWORK_RECORD}`] as const;
export const NETWORK_GRANT_SCOPE: RecordScopeSpec = {resources:[...APP_NETWORK_SCOPES], ops:['read','write']};
export interface PersonalNetworkConsent {app:'saltexchange'; owner:string}
/** The network extension is never part of genesis, global scope coverage or organization renewal. */
export function personalInteractionScopes(principal:string, consent?:PersonalNetworkConsent): ReadonlyArray<RecordScopeSpec> {
  if (!consent) return INTERACTIONS_APP_SCOPES;
  if (consent.app !== 'saltexchange' || consent.owner !== principal.toLowerCase() ||
      !/^0x[0-9a-f]{40}$/.test(consent.owner) || /^0x0+$/.test(consent.owner)) throw Error('Invalid personal network consent');
  return [...INTERACTIONS_APP_SCOPES, NETWORK_GRANT_SCOPE];
}

/** A person's own acceptance of a relying app's terms (`agreement-acceptance:<releaseId>`, one per accepted release) — written
 *  by the app under its self-vault grant, read and withdrawn by the person's own Home. ADDITIVE, like the friendship scopes:
 *  a grant signed before this line is re-issued by the Home's coverage check. */
export const APP_AGREEMENT_SCOPES = ['vault:agreement-acceptance:*'] as const;
/** Spec 401 §10 step 3 — the LEGACY `contact:<sa>` records, until each person's have moved to `friend:`: read to move
 *  them, write to mark one withdrawn that could not move, DELETE to remove the old record once moved (a tombstone is a
 *  distinct op at the record-scope gate). The product grants this, never the substrate; drop it when no vault holds one. */
export const APP_LEGACY_CONTACT_MIGRATION_SCOPES = ['vault:contact:*'] as const;

/** Faith apps maintain these records; Home's agents read them under their OWN storage grant.
 * Release to an Ask is separately enforced by the faith skill. Additive; no existing grant is invalidated. */
export const APP_FAITH_READ_SCOPES = [
  'vault:faith.context:manifest', 'vault:faith.journey:*', 'vault:faith.prayer:*',
  'vault:faith.reading:*', 'vault:faith.preference:*',
  ...['church','campus','service','event','sermon','sermon-insight','podcast','community','group','study','serve','strategy','resource','journey','prayer','reading'].map(name => `vault:church.${name}:*`),
] as const;

/** Spec 448 §0 — the organization records a STEWARD manages through the organization's own agent (its InteractionsDO
 *  reads and writes them under the organization's interactions grant, after verifying the steward's oversight wire):
 *  the profile and lifecycle a steward edits, an alliance's member list, a workspace's governance pair, the mission
 *  registry's records, the Card Studio's records, the person's own steward projection, and the entitlement
 *  administration capability (`vault:entitlements.admin`, judged by the vault). ADDITIVE, never REQUIRED_SCOPES: a grant
 *  signed before this line keeps working and is re-issued by the Home's coverage check. */
export const APP_STEWARD_RECORD_SCOPES = [
  'vault:org.profile', 'vault:org.lifecycle', 'vault:impact-alliance-members', 'vault:impact-relationships',
  'vault:workspace:*', 'vault:workspace.governor', 'vault:cardroom.mission.*', 'vault:agent-cards:*',
] as const;
/** The records a CHURCH's steward keeps through the church's own agent: its content and its operating records. Written only
 *  this way — the app a visitor uses holds no grant of its own. Not here: a check-in, a room ledger or a name someone chose
 *  to share, which are other people's records and are never a steward's to write.
 *  ONLY A CHURCH'S OWN GRANT NAMES THESE (`provision-org-planes.mts --church`). They are not in INTERACTIONS_APP_SCOPES: no
 *  person and no other organization is asked for them, and without them in the grant the vault refuses the write. */
export const APP_CHURCH_RECORD_SCOPES = [
  'church', 'campus', 'service', 'event', 'sermon', 'sermon-insight', 'podcast', 'community', 'group', 'serve', 'strategy', 'resource', 'room', 'processing',
].map((name) => `vault:church.${name}:*`).concat('vault:faith.church-profile:*'); // …and its public profile, which `church.describe` answers from
export const CHURCH_GRANT_SCOPES: ReadonlyArray<RecordScopeSpec> = [{ resources: APP_CHURCH_RECORD_SCOPES, ops: ['read', 'write', 'delete'] }];
export const ENTITLEMENT_ADMIN_SCOPE = 'vault:entitlements.admin' as const;

/** May a steward WRITE `recordType` (bare, no `vault:`) through the organization's agent? Exactly the families above —
 *  a steward never writes the interaction plane's own records (board, inbox, directory) around its object. */
export function stewardWritableRecord(recordType: string): boolean {
  return [...APP_STEWARD_RECORD_SCOPES, ...APP_CHURCH_RECORD_SCOPES].some((scope) => {
    const bare = scope.slice('vault:'.length);
    return bare.endsWith('*') ? recordType.startsWith(bare.slice(0, -1)) && recordType.length > bare.length - 1 : recordType === bare;
  });
}

export const INTERACTIONS_APP_SCOPES: ReadonlyArray<RecordScopeSpec> = [
  { resources: [...APP_COORDINATION_READ_SCOPES, ...APP_OWN_NAMESPACE_READ_SCOPES, ...APP_FAITH_READ_SCOPES], ops: ['read'] },
  { resources: [...APP_OWN_NAMESPACE_SEED_SCOPES, ...APP_ASSESSMENT_SCOPES, ...APP_DOMAIN_RECORD_SCOPES, ...APP_CREDENTIAL_SCOPES, ...APP_IDENTITY_SCOPES, ...APP_FRIENDSHIP_SCOPES, ...APP_AGREEMENT_SCOPES], ops: ['read', 'write'] },
  { resources: [...APP_LEGACY_CONTACT_MIGRATION_SCOPES], ops: ['read', 'write', 'delete'] },
  { resources: [...APP_STEWARD_RECORD_SCOPES], ops: ['read', 'write', 'delete'] },
  { resources: [ENTITLEMENT_ADMIN_SCOPE], ops: ['read', 'write'] },
];

/** THE INTERACTIONS GRANT AS BUILT — the package core then this product's extension, in the order
 *  `interactionsGrantScopes(server, INTERACTIONS_APP_SCOPES)` emits them. What a stored grant is judged against. */
export const INTERACTIONS_GRANT_SCOPES: ReadonlyArray<RecordScopeSpec> = [...INTERACTIONS_GRANT_CORE_SCOPES, ...INTERACTIONS_APP_SCOPES];

/** THE INBOX-DELIVERY GRANT (spec 322 W3f) — the one definition the Home's enable ceremony, the runtime's genesis planes
 *  and the runtime's grant store read. WRITE-only on the mail records (a body appended, never read back by the delivery
 *  plane); invite tracking and the organization's content artifacts read+write. */
export const INBOX_DELIVERY_GRANT_SCOPES: ReadonlyArray<RecordScopeSpec> = [
  { resources: ['vault:message.body:dm:*', 'vault:inbox.data'], ops: ['write'] },
  { resources: ['vault:org.invite:*'], ops: ['read', 'write'] },
  { resources: ['vault:content.*'], ops: ['read', 'write'] },
];

export * from './grant-requirement';

// Spec 445 (audit RUNC-1) — the oversight wire's targets, shared by the code that mints it and the code that
// recognises it. Pure; the recogniser is the `@ap-home/shared/oversight-check` subpath (server-side only).
export * from './oversight-targets';

/** The code `/harness/ask` answers (503) on an estate that runs no harness agent (Global.Church, by design). A screen
 *  whose record is already written may finish on exactly this; any other refusal is a failure. */
export const NO_HARNESS_AGENT = 'no_harness_agent';
