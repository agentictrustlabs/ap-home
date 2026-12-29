// WHICH EVENTS ARE AUTHORITY AND WHICH ARE TELEMETRY — spec 450 M14, decision B6 (2026-12-04).
//
// An AUTHORITY event is a decision about who may act, or an act done for a principal: storing / revoking a grant or a
// wire, setting a role or a membership, turning on an agent that acts unattended, pairing a host, issuing an invitation
// or a credential facet, admitting a task under a delegation, approving / signing / publishing a card. It is REQUIRED:
// recorded before it runs in the chained store, or it does not run (`required-audit.ts`, `harness-audit.ts`).
//
// TELEMETRY is everything else that writes: a person's own message, post, reaction or record write (her session is the
// authority; the vault is the record of the words, ADR-0055), coordination bookkeeping whose acts run under the harness
// or a task rail's own gate, a playbook assignment (a playbook is never authority, spec 354), rate-limit and routing
// notes. It stays best effort (`buildAuditSink`) on the SENDER's object. A message still reaches the recipient through
// its A2A door, whose admission IS required (`auditedIngress`): a recipient whose store refuses fails the task, and the
// sender answers 503 and records nothing as sent (review B1). READS are neither.
//
// The tables are total over the ops the object serves: `test/audit-b6-m14.test.ts` enumerates every op literal in
// `interactions-do.ts` and fails on one that is unclassified. An op missing from all three at runtime is treated as
// AUTHORITY (the safe default), so forgetting a table entry costs availability, never a record.
import { hashDelegation, type Delegation } from '@agenticprimitives/delegation';
import type { SkillHandler, SkillResult } from '@agenticprimitives/a2a';
import type { RequiredAuditSink } from '@agenticprimitives/audit';
import type { Address } from 'viem';
import { recordedEffect } from './required-audit.js';
import { doorPosture } from './a2a-door-observations.js';

const r = (why: string) => why;

/** Interactions ops that are AUTHORITY acts — required, recorded before they run. */
export const REQUIRED_INTERACTIONS_OPS: Readonly<Record<string, string>> = Object.freeze({
  'grant': r('stores the principal\'s interactions grant (a delegation)'),
  'internal.holder.organization': r('private organization membership delivery under the holder grant'),
  'internal.holder.grant': r('the holder approved a mailbox-only delegation'),
  'internal.network.authorization': r('activates or removes a scoped personal network signing mandate'),
  'grant.delivery.put': r('stores the delivery grant (a delegation)'),
  'invite.token': r('mints an invitation token — a credential for the invitee'),
  'invite.put': r('a steward writes an invitation — issues a credential'),
  'signing.wireEnable': r('stores the wire the agent signs with'),
  'signing.wireClear': r('clears the wire the agent signs with'),
  'messaging.wireEnable': r('stores the messaging wire'),
  'messaging.wireDisable': r('clears the messaging wire'),
  'archetype.grantPut': r('stores an archetype dispatch grant'),
  'archetype.grantRevoke': r('revokes an archetype dispatch grant'),
  'consult.grantPut': r('stores a consultability grant'),
  'consult.grantRevoke': r('revokes a consultability grant'),
  'readgrant.put': r('stores a read grant'),
  'readgrant.revoke': r('revokes a read grant'),
  'studygrant.put': r('stores a study grant'),
  'studygrant.revoke': r('revokes a study grant'),
  'consult.routingEnable': r('lets the organization\'s agent route questions to members unattended'),
  'consult.routingDisable': r('stops unattended routing'),
  'inbox.assistantEnable': r('lets the person\'s agent reply for her unattended'),
  'inbox.assistantDisable': r('stops the unattended inbox assistant'),
  'channels.assistantEnable': r('lets the organization\'s agent post in a topic unattended'),
  'channels.assistantDisable': r('stops the unattended topic assistant'),
  'autowork.enable': r('lets the organization\'s agent work endeavors unattended'),
  'autowork.disable': r('stops unattended endeavor work'),
  'org.recordMembership': r('admits a member — a role in the organization'),
  'credential.receive': r('keeps a credential delivered about this organization — its own object verified it'),
  'org.setMemberRole': r('sets a member\'s role'),
  'org.endMembership': r('ends a membership'),
  'internal.member.workspaceAccept': r('checks a private workspace approval and records the organization membership'),
  'internal.member.setRole': r('the organization\'s agent sets a member\'s role under the steward\'s mandate'),
  'directory.publish': r('publishes the agent in a directory'),
  'directory.revoke': r('withdraws a directory listing'),
  'directory.remove': r('removes a directory entry'),
  'channels.invite': r('invites a participant into a channel — grants it read'),
  'channels.revokeParticipant': r('removes a participant\'s channel access'),
  'channels.acceptInvite': r('accepts a channel invitation — takes up its access'),
  'runtime.pairing.mint': r('mints a pairing code for a runtime host'),
  'runtime.pairing.complete': r('completes a runtime pairing — a host may act for the agent'),
  'runtime.pairing.cancel': r('cancels a runtime pairing'),
  'internal.runtime.pairing.claim': r('a host claims a pairing'),
  'internal.runtime.pairing.take': r('a host takes up a pairing'),
  'runtime.host.put': r('sets where the agent runs'),
  'runtime.standing.put': r('stores a standing (act-as-me) grant'),
  'issuer.facet.put': r('stores a credential issuer facet'),
  'internal.resolution.grant': r('records a resolution grant issued to this principal'),
  'internal.resolution.approve': r('the owner approves a resolution request (issues a grant)'),
  'internal.resolution.revoke': r('revokes a resolution grant'),
  'channels.create': r('creates a topic — with `members` it is members-only and admits each listed address as a reader, the same effect `channels.invite` has (review B2)'),
  'relationships.merge': r('stores steward / member relationship WIRES on the person\'s record — each is verified on chain where it is spent, but storing a wire is an authority act by this table\'s own rule (review F4)'),
  'steward.entitlement.issue': r('a steward issues an entitlement to another agent — a grant of read on the organization\'s records (review F3; prefix-dispatched)'),
  'steward.entitlement.revoke': r('a steward revokes an entitlement (review F3)'),
  'steward.entitlement.group': r('a steward changes an entitlement group\'s membership — widens or narrows who may read (review F3)'),
});

/** Interactions ops that WRITE but are telemetry — best effort, kept as they were. */
export const TELEMETRY_INTERACTIONS_OPS: Readonly<Record<string, string>> = Object.freeze({
  'messaging.send': r('the person\'s own message: her session authorizes it, the vault holds the words'),
  'internal.messaging.send': r('the runtime sends as the person under her stored wire — the act is recorded by the run that asked'),
  'channels.post': r('a person\'s own topic post'),
  'channels.react': r('a reaction'),
  'internal.channels.create': r('the runtime creates a topic for a run that already recorded its act'),
  'internal.channels.post': r('a task rail\'s post — recorded by the rail\'s own gate (task-rail.*, harness.act.begin)'),
  'internal.inbox.post': r('the inbox rail\'s reply — recorded by the rail\'s own gate'),
  'internal.endeavor.post': r('a work note — the work act is recorded by the endeavor-work rail\'s gate'),
  'dm.body.put': r('message body to the vault'),
  'internal.dm.body.put': r('message body to the vault'),
  'inbox.put': r('the person\'s own inbox write'),
  'internal.deliver': r('an admitted A2A delivery — the admission is recorded at the A2A door (a2a.ingress.*)'),
  'controlevents.append': r('a control-plane event log append'),
  'content.put': r('a content write — the vault records delegated writes in its own required sink'),
  'record.put': r('the person\'s own vault record write — vault-recorded'),
  'steward.record.put': r('a steward\'s delegated record write — vault-recorded'),
  'member.profile.put': r('a member\'s own profile'),
  'membership.put': r('the person\'s own membership note (self only)'),
  'internal.profile.merge': r('profile merge — vault-recorded'),
  'internal.household.record': r('household record — vault-recorded'),
  'internal.email.admit': r('an inbound email admitted to the inbox'),
  'internal.holder.name': r('consent for a proof about an owned name, under live custody, memory only'),
  'internal.web-identity.write': r('the person publishes or withdraws her web address — her agent signed what is published, and her vault records both'),
  'internal.holder.requests': r('a verifier\'s waiting question, kept ten minutes — nothing is shown until the person signs, and that signature is judged and spent by the presenter'),
  'internal.holder.mailbox': r('private mailbox access under the current grant, writes are recorded by the vault'),
  'internal.network.state': r('private owner record under an existing network mandate — vault-recorded'),
  'internal.friend.request': r('a friend request note beside its signed grant (the grant is minted under a mandate)'),
  'channels.assistantSkill.put': r('a topic playbook — a playbook is never authority (spec 354)'),
  'channels.archetypeAssignment.put': r('an archetype assignment — a playbook is never authority (spec 354)'),
  'endeavor.request': r('coordination request — its acts run under the harness / rail gates'),
  'endeavor.adoptPlan': r('coordination plan adoption — its acts run under the harness / rail gates'),
  'internal.endeavor.request': r('coordination bookkeeping'),
  'internal.endeavor.proposePlan': r('coordination bookkeeping'),
  'internal.endeavor.create': r('coordination bookkeeping'),
  'internal.endeavor.adoptPlan': r('coordination bookkeeping'),
  'internal.endeavor.satisfyStep': r('coordination bookkeeping — the deliverable was recorded by the work rail'),
  'internal.endeavor.satisfy': r('coordination bookkeeping — the answer was recorded by the work rail'),
  'internal.coordination.vaultWrite': r('a coordination record write — vault-recorded'),
  'internal.coordination.lease': r('a coordination lease (serving plane)'),
  'internal.library.catalogEdit': r('a library catalog edit — vault-recorded'),
  'search.reindex': r('a search index rebuild (serving plane)'),
  'directory.setLocalName': r('a personal label for an agent'),
  'internal.runtime.wake.put': r('a wake ping'),
  'internal.invite.decline': r('the invitee declines — nothing is granted'),
  'internal.resolution.settle': r('bookkeeping on a sent request; the grant is untouched'),
  'internal.resolution.request': r('a request for a resolution grant — nothing is granted until the owner approves'),
  'internal.resolution.project': r('a projection of resolution state (serving plane)'),
  'internal.applications.append': r('an admission application — the decision is org.recordMembership'),
  'applications.put': r('an admission application — the decision is org.recordMembership'),
});

/** Ops that only READ (or answer a status) — neither required nor telemetry. Includes the in-Worker reads of a stored
 *  wire: handing a wire to the runtime is not an act; spending it is, and that is recorded where it is spent. */
export const READ_INTERACTIONS_OPS: ReadonlySet<string> = new Set([
  'applications.get', 'applications.mine', 'archetype.grantStatus', 'autowork.get', 'channels.archetypeAssignment.get', 'channels.workspacePlaybook.read',
  'channels.assistantSkill.get', 'channels.list', 'channels.participants', 'channels.read', 'consult.grantStatus',
  'consult.routingStatus', 'content.get', 'content.getMany', 'content.shared', 'directory.list', 'gateway.inbox.get',
  'grants.list', 'inbox.assistantGet', 'inbox.body.get', 'inbox.body.getMany', 'inbox.get', 'internal.archetype.grant',
  'internal.archetype.hosts', 'internal.assistantSkill.get', 'internal.channels.read', 'internal.consult.context',
  'internal.consult.eligible', 'internal.consult.grant', 'internal.consult.orgWire', 'internal.coordination.vaultQuery',
  'internal.coordination.vaultRead', 'internal.coordination.vaultSurvey', 'internal.endeavor.state', 'internal.grant.byDigest',
  'internal.grants.audit', 'internal.inbox.read', 'internal.library.packages', 'internal.library.paged', 'internal.library.skillMd',
  'internal.member.current', 'internal.member.networkWitness', 'internal.member.workspaceInvitation', 'internal.member.recorded', 'internal.member.role', 'internal.op.lookup', 'internal.readgrant.list',
  'internal.readgrant.wire', 'internal.resolution.status', 'internal.search.query', 'internal.session.leaf', 'internal.signing.wire',
  'internal.studygrant.wire', 'internal.web-identity.read', 'internal.wire.current', 'invite.claim', 'invite.get', 'membership.get', 'messaging.wireStatus',
  'org.membership.mine', 'org.membership.role', 'readgrant.list', 'record.get', 'record.list', 'relationships.get', 'runtime.host.get', 'runtime.pairing.list',
  'runtime.standing.list', 'runtime.wake.get', 'search.query', 'signing.wireStatus', 'status', 'steward.entitled.get', 'steward.entitlement.list',
  'steward.record.get', 'steward.record.getMany', 'steward.record.list', 'studygrant.list',
]);

export type InteractionsOpClass = 'authority' | 'telemetry' | 'read';
/** The class of an interactions op. Unlisted ⇒ authority (fail safe: a forgotten entry costs availability, not a record). */
export function interactionsOpClass(op: string): InteractionsOpClass {
  if (op in REQUIRED_INTERACTIONS_OPS) return 'authority';
  if (op in TELEMETRY_INTERACTIONS_OPS) return 'telemetry';
  if (READ_INTERACTIONS_OPS.has(op)) return 'read';
  return 'authority';
}

// ── the A2A door ────────────────────────────────────────────────────────────────────────────────────────────────────
/** Skills whose admission is NOT required in this store, and why. Every other skill — including `archetype.<slug>` and
 *  one registered tomorrow — is an authority decision at the door and is required. */
export const TELEMETRY_INGRESS_SKILLS: Readonly<Record<string, string>> = Object.freeze({
  echo: r('public proof-of-life: returns the caller\'s own input; spends no grant of this agent'),
});

export interface IngressAuditOptions {
  /** The REQUIRED store, resolved per task (`null` ⇒ none bound ⇒ refused). */
  sink: () => RequiredAuditSink | null;
  agentSA: string;
  chainId: number;
  delegationManager: Address;
  log?: (line: string) => void;
  /** spec 450 M13/M16 — the chain reads this task's admission and dispatch rested on (the door's act observations), carried
   *  in the event's posture. Absent or empty ⇒ the posture says `observations: 0`. */
  observationsOf?: (ctx: object) => ReadonlyArray<Record<string, string | number | boolean | null>> | undefined;
}

/** Control flow an A2A handler throws (`requestAuth`, `requestHandoff`): not an error, never swallowed. */
const isControlFlow = (e: unknown): boolean => /^(AuthRequired|HandoffRequested)$/.test(String((e as { name?: unknown })?.name ?? ''));

/** Wrap each handler: admission recorded before it runs, outcome after (B6). The delegation is recorded by its digest;
 *  the task input and any artifact body never enter the store. */
export function auditedIngress(handlers: SkillHandler[], o: IngressAuditOptions): SkillHandler[] {
  return handlers.map((h) => (h.skill in TELEMETRY_INGRESS_SKILLS ? h : {
    ...h,
    handle: async (ctx) => {
      let delegationHash: string | null = null;
      try { delegationHash = hashDelegation(ctx.delegation as Delegation, o.chainId, o.delegationManager); } catch { /* recorded as null */ }
      const rec = await recordedEffect<SkillResult>({
        sink: o.sink(), kind: 'a2a.ingress', ...(o.log ? { log: o.log } : {}),
        actor: { type: 'service', id: String(ctx.sender).toLowerCase() },
        subject: { type: 'a2a-task', id: String(ctx.taskId) }, correlationId: String(ctx.taskId),
        context: { skill: h.skill, agent: o.agentSA.toLowerCase(), principal: String(ctx.principal).toLowerCase(), sender: String(ctx.sender).toLowerCase(), delegationHash },
        posture: doorPosture(o.observationsOf?.(ctx) ?? [], { basis: 'delegation', via: 'a2a' }),
      }, () => h.handle(ctx), (res) => ({ outcome: res.state === 'failed' ? 'error' : 'success', ...(res.state === 'failed' && res.error ? { reason: String(res.error) } : {}), context: { state: res.state } }),
      (e) => (isControlFlow(e) ? { outcome: 'success', reason: String((e as { name?: unknown }).name), context: { state: 'suspended' } } : { outcome: 'error', reason: e instanceof Error ? e.message : String(e) }));
      if (!rec.performed) return { state: 'failed', error: rec.words };
      // The handler ran and its outcome could not be recorded: the task's effect exists; say so on the result, loudly.
      if (rec.auditUnrecorded) return { ...rec.value, ...(rec.value.state === 'failed' ? {} : { auditUnrecorded: rec.auditUnrecorded }) } as SkillResult;
      return rec.value;
    },
  }));
}

