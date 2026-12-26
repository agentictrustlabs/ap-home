// Private Connect issuer port. Only the authorized issuer harness can construct
// this object. Neither the browser nor a generic vault write can choose a grant.
//
// SILENT ISSUANCE (Ring 0 spec 465 §6.2.0). The head (sequence, count, inventory digest) and its on-chain commitment
// move only in `publish`, the scheduled act. An issuance or a status command is a private write into the INTAKE of
// the current sequence and changes nothing a third party can read:
//
//   enqueue(operation, origin)   an issued credential's origin, authorized now, kept for the next scheduled act
//   defer(command)               a suspend / reinstate / revoke, authorized now, kept for the next scheduled act
//   publish(sequence)            everything in the intake of `sequence`, as ONE head `sequence + 1`. With an empty
//                                intake the head still moves: the chain shows a clock, not the issuer's activity.
//                                Exception, kept from the earlier design: an issuer with NO credential at all has
//                                only its enrollment head, so nothing is published until the first one exists
//   covers(digest, slots)        may this credential be delivered against the head confirmed now?
//
// `publish` closes the intake before it reads it, and an intake write is conditional on the intake being open, so an
// item is either in the act that closes its sequence or refused and offered to the next one. Nothing is in between.
import {
  allocateStatusListIndex, createCredentialStatusHistory, credentialDigestOf as digest, CredentialStatusHistoryError,
  credentialStatusHead, MIN_STATUS_LIST_ENTRIES, planCredentialStatusChange, restoreCredentialStatusSlots,
  type CredentialStatusCommand, type CredentialStatusHeadV1, type CredentialStatusHistoryV1,
  type CredentialStatusOrigin, type CredentialStatusPorts, type Hex32,
} from '@agenticprimitives/verifiable-credentials';
import { VaultRevConflictError } from './db.js';
import { issuerStatusStore, PUBLICATION_RECORD_PREFIX } from './credential-status-store.js';
import { createPublicationJournal, statusCommitmentCall, type JournalOptions } from './issuer-publication-journal.js';
import { VAULT_RECORD_PREFIX, type DemoVault } from './vault.js';

type Allocation = { issuer: string; operation: Hex32; policyDigest: Hex32 };
type Pair = CredentialStatusOrigin['slots'];
type History = CredentialStatusHistoryV1;
/** One private intake record. Immutable; it names the publication sequence whose act will take it. */
type Intake = { type:'IssuerStatusIntakeV1'; issuer:string; sequence:number } &
  ({ kind:'origin'; reservation:Hex32; origin:CredentialStatusOrigin } | { kind:'command'; command:CredentialStatusCommand });
type Item = { resource:string; data:Intake };
export type StatusRefusal = { operationId:Hex32; reason:string };
/** The fixed content of one scheduled act. Written before the journal is blocked; a retry reads it, never rebuilds it. */
type Batch = { type:'IssuerScheduledBatchV1'; issuer:string; sequence:number;
  items:{ resource:string; digest:Hex32 }[]; refused:StatusRefusal[] };
/** Most items one sequence takes. A later one waits for the next scheduled act (its delivery stays pending). */
export const MAX_INTAKE = 256;
/** `reserve` throws this, and only this, when there is no final head to reserve under at the moment. */
export const HEAD_NOT_FINAL = 'issuer_head_not_final';
export interface IssuerActOptions extends JournalOptions {
  vault: Pick<DemoVault,'readStored'|'writeGuarded'|'livePrefix'>;
  /** Ordered, operator-pinned Connect keys. Each facet has an independent list. */
  facets: readonly [string,string];
  authorizeReservation(input: Allocation): Promise<boolean>;
  authorizeInventory(issuer:string): Promise<boolean>;
  authorizeStatus: CredentialStatusPorts['authorize'];
}

function check(value:unknown): asserts value {
  if (!value) throw Error('issuer_status_refused');
}
const hash=(h:unknown)=>typeof h==='string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(h);
const prefix=VAULT_RECORD_PREFIX+PUBLICATION_RECORD_PREFIX;

export function createIssuerStatusActs(options:IssuerActOptions) {
  const {vault,authorizeReservation,authorizeInventory,authorizeStatus}=options;
  const profile=Object.freeze({...options.profile});
  const owner=profile.issuer.toLowerCase();
  const issuer='eip155:'+profile.chainId+':'+owner;
  const facets=[...options.facets];
  check(facets.length===2 && /^issuer-key:vc-jose:[a-z0-9-]+$/.test(facets[0]!) &&
    facets[0]!.replace(':vc-jose:',':sd-jwt:')===facets[1]);
  const journal=createPublicationJournal({...options,profile});
  const store=issuerStatusStore(vault,owner,profile.chainId);
  const histories=async()=>{
    check(await authorizeInventory(issuer)===true);
    // Core replays the untrusted data before any use as a head or inventory.
    return await store.histories() as unknown as CredentialStatusHistoryV1[];
  };
  const pair=(slots:Pair)=>{
    check(Array.isArray(slots) && slots.length===2 && slots.every((s,i)=>
      s.list===facets[i] && Number.isSafeInteger(s.index) && s.index>=0 && s.index<MIN_STATUS_LIST_ENTRIES));
  };
  const reservationKey=(operation:Hex32)=>prefix+'reservation:'+operation;
  const slotKey=(list:string,index:number)=>prefix+'slot:'+list+':'+index;
  async function immutable(resource:string,data:object) {
    try {await vault.writeGuarded(owner,resource,data,{expectRev:-1});return true;}
    catch(e){if(e instanceof VaultRevConflictError)return false;throw e;}
  }
  async function readReservation(input:Allocation) {
    const row=await vault.readStored(owner,reservationKey(input.operation));
    if(!row)return null;
    const r=row.data as Allocation & {slots:Pair};
    check(!row.deleted && row.rev===0 && r?.issuer===issuer && r.operation===input.operation &&
      r.policyDigest===input.policyDigest);
    pair(r.slots);
    for(const {list,index} of r.slots) {
      const slot=await vault.readStored(owner,slotKey(list,index));
      check(slot && !slot.deleted && slot.rev===0 && digest(slot.data as object)===digest(input));
    }
    return r.slots;
  }

  async function reserve(operation:Hex32,policyDigest:Hex32) {
    const input=Object.freeze({issuer,operation,policyDigest});
    check(hash(operation) && hash(policyDigest) && await authorizeReservation(input)===true);
    const existing=await readReservation(input);
    if(existing)return existing;
    const current=await journal.readFinalizedHead(issuer);
    // No final head now (a scheduled act is in flight, or finality could not be read): not a refusal of this
    // reservation, and said apart so the caller may ask again (spec 466 L6). Nothing was claimed.
    if(!current)throw Error(HEAD_NOT_FINAL);
    // NO INVENTORY REPLAY HERE (spec 466 L15). Every slot any credential holds was claimed by the unique insert
    // below, when it was reserved, and a slot record is never deleted or recycled. So the insert alone decides
    // whether an index is free: an index held by a published credential, a waiting one or an abandoned reservation
    // already has its record, and the insert fails. Reading every history to learn the same thing cost two vault
    // reads per credential ever issued, on every new reservation. The inventory is still replayed and authenticated
    // against the head where a decision depends on it: at delivery (`covers`), at a status command (`defer`) and
    // in the scheduled act (`publish`, `finalize`).
    const slots=[];
    for(const list of facets) {
      const index=await allocateStatusListIndex({maxAttempts:128,isAllocated:async i=>
        // The unique insert is the claim. Never recycle an abandoned slot,
        // even if a competing retry won the operation or the process stopped.
        !await immutable(slotKey(list,i),input)});
      slots.push({list,index});
    }
    check(options.now()<current.freshUntilMs && await authorizeReservation(input)===true);
    await immutable(reservationKey(operation),{...input,slots});
    const winner=await readReservation(input);
    check(winner);
    return winner;
  }

  const intakePrefix=(sequence:number)=>prefix+'intake:'+sequence+':';
  const closingKey=(sequence:number)=>prefix+'closing:'+sequence;
  const batchKey=(sequence:number)=>prefix+'batch:'+sequence;
  const same=(a:object,b:object)=>digest(a)===digest(b);
  const order=(a:string,b:string)=>a<b?-1:a>b?1:0;

  async function readIntake(resource:string,sequence:number):Promise<Intake|null> {
    const row=await vault.readStored(owner,resource);
    if(!row)return null;
    const d=row.data as Intake;
    check(!row.deleted && row.rev===0 && d?.type==='IssuerStatusIntakeV1' && d.issuer===issuer && d.sequence===sequence &&
      (d.kind==='origin' ? resource===intakePrefix(sequence)+'origin:'+d.origin?.credentialDigest && hash(d.reservation)
        : d.kind==='command' && resource===intakePrefix(sequence)+'command:'+d.command?.operationId));
    return d;
  }
  async function intake(sequence:number):Promise<Item[]> {
    check(await authorizeInventory(issuer)===true);
    const items:Item[]=[];
    for(const {resource} of await vault.livePrefix(owner,intakePrefix(sequence))) {
      const data=await readIntake(resource,sequence);
      check(data);
      items.push({resource,data});
    }
    return items.sort((a,b)=>order(a.resource,b.resource));
  }
  /** Write into the intake of `sequence` only while no act has closed it: one statement, no window. */
  async function offer(resource:string,data:Intake) {
    try { await vault.writeGuarded(owner,resource,data,{expectRev:-1,guard:{resource:closingKey(data.sequence),rev:-1}}); }
    catch(e){if(!(e instanceof VaultRevConflictError))throw e;}
    const kept=await readIntake(resource,data.sequence);
    check(kept && same(kept,data));
  }

  /**
   * The histories this intake produces over `rows`. Origins first, then each credential's commands in revision
   * order; among commands for one revision a revoke goes first, so a revocation never loses a tie to a reinstatement.
   * An origin was authorized when it was offered and is not asked again: by now its credential is delivered, and
   * leaving it out would leave a live credential outside the inventory. A command is authorized again here, against
   * the exact history it now changes; `asked` limits that to one command (the one being offered).
   */
  async function resolve(rows:readonly History[],items:readonly Item[],asked?:Hex32) {
    const state=new Map<string,History>(rows.map(h=>[h.credentialDigest,h]));
    const touched=new Set<string>();
    const refused:StatusRefusal[]=[], accepted:Item[]=[], duplicates=new Set<string>();
    for(const item of items) {
      if(item.data.kind!=='origin')continue;
      const initial=createCredentialStatusHistory(item.data.origin);
      pair(initial.slots as Pair);
      const held=state.get(initial.credentialDigest);
      check(!held || same({...held,events:[]},initial));
      if(!held)state.set(initial.credentialDigest,initial);
      touched.add(initial.credentialDigest);
      accepted.push(item);
    }
    const commands=items.flatMap(item=>item.data.kind==='command'?[{item,command:item.data.command}]:[]).sort((a,b)=>
      order(a.command.credentialDigest,b.command.credentialDigest) || a.command.expectedRevision-b.command.expectedRevision ||
      Number(a.command.action!=='revoke')-Number(b.command.action!=='revoke') || order(a.command.operationId,b.command.operationId));
    for(const {item,command} of commands) {
      const before=state.get(command.credentialDigest);
      let reason:string|undefined;
      if(!before)reason='history_missing';
      else try {
        const plan=planCredentialStatusChange(before,command);
        if(plan.duplicate)duplicates.add(command.operationId);
        else if(asked===undefined || asked===command.operationId) {
          const permission=await authorizeStatus({request:structuredClone(command),priorDigest:digest(before) as Hex32,
            nextDigest:digest(plan.history) as Hex32});
          if(permission!=='authorized')reason=permission==='denied'?'authority_denied':'authority_indeterminate';
        }
        if(!reason)state.set(command.credentialDigest,plan.history);
      } catch(e) {
        if(!(e instanceof CredentialStatusHistoryError))throw e;
        reason=e.reason;
      }
      if(reason)refused.push({operationId:command.operationId,reason});
      else {touched.add(command.credentialDigest);accepted.push(item);}
    }
    return {state,touched,refused,accepted,duplicates};
  }

  /**
   * Keep an issued credential's origin for the next scheduled act. This is the private inventory write an issuance
   * makes; nothing public changes. It requires the exact reservation, the issued record and live authority, as the
   * per-issuance act did. Safe to repeat: the same origin is the same record, and one already published is `published`.
   */
  async function enqueue(reservation:Hex32,origin:CredentialStatusOrigin):Promise<'queued'|'published'> {
    const request=structuredClone(origin);
    check(request.issuer===issuer && hash(reservation));
    const allocation=Object.freeze({issuer,operation:reservation,policyDigest:request.policyDigest});
    check(await authorizeReservation(allocation)===true);
    const slots=await readReservation(allocation);
    check(slots && same({slots},{slots:request.slots}));
    const initial=createCredentialStatusHistory(request);
    const snapshot=await store.load(request.credentialDigest);
    check(snapshot.issuanceDigest===request.issuanceDigest);
    if(snapshot.history) {
      check(same({...snapshot.history,events:[]},initial));
      return 'published';
    }
    check(await authorizeStatus({request:structuredClone(request),priorDigest:null,nextDigest:digest(initial) as Hex32})==='authorized');
    const current=await journal.readFinalizedHead(issuer);
    check(current && options.now()<current.freshUntilMs);
    const sequence=current.head.sequence;
    const resource=intakePrefix(sequence)+'origin:'+request.credentialDigest;
    if(!await readIntake(resource,sequence))
      check((await vault.livePrefix(owner,intakePrefix(sequence))).length<MAX_INTAKE);
    await offer(resource,{type:'IssuerStatusIntakeV1',issuer,sequence,kind:'origin',reservation,origin:request});
    return 'queued';
  }

  /**
   * Keep a status command for the next scheduled act. It is planned against the history as the intake will leave it
   * and authorized now; the scheduled act plans and authorizes it again before it is written.
   */
  async function defer(command:CredentialStatusCommand):
    Promise<{outcome:'queued'|'duplicate';sequence:number}|{outcome:'refused';reason:string}> {
    const request=structuredClone(command);
    check(request.issuer===issuer && hash(request.operationId));
    const current=await journal.readFinalizedHead(issuer);
    check(current && options.now()<current.freshUntilMs);
    const sequence=current.head.sequence;
    const rows=await histories();
    restoreCredentialStatusSlots(current.head,rows);
    const resource=intakePrefix(sequence)+'command:'+request.operationId;
    const data:Intake={type:'IssuerStatusIntakeV1',issuer,sequence,kind:'command',command:request};
    const queued=(await intake(sequence)).filter(item=>item.resource!==resource);
    check(queued.length<MAX_INTAKE);
    const {refused,duplicates}=await resolve(rows,[...queued,{resource,data}],request.operationId);
    const mine=refused.find(r=>r.operationId===request.operationId);
    if(mine)return {outcome:'refused',reason:mine.reason};
    if(duplicates.has(request.operationId))return {outcome:'duplicate',sequence};
    await offer(resource,data);
    return {outcome:'queued',sequence};
  }

  async function readBatch(sequence:number):Promise<Batch|null> {
    const row=await vault.readStored(owner,batchKey(sequence));
    if(!row)return null;
    const b=row.data as Batch;
    check(!row.deleted && row.rev===0 && b?.type==='IssuerScheduledBatchV1' && b.issuer===issuer && b.sequence===sequence &&
      Array.isArray(b.items) && Array.isArray(b.refused));
    return b;
  }
  /** Bring one credential's stored history to `target`, one revision per guarded write. */
  async function bring(target:History) {
    for(;;) {
      const snapshot=await store.load(target.credentialDigest);
      const held=snapshot.history as unknown as History|null;
      const have=held?held.events.length:-1;
      check(snapshot.issuanceDigest===target.issuanceDigest && have<=target.events.length &&
        (!held || same(held,{...target,events:target.events.slice(0,have)})));
      if(have===target.events.length)return;
      check(await snapshot.commit({...target,events:target.events.slice(0,have+1)})==='written');
    }
  }

  /**
   * THE SCHEDULED ACT. Replace head `sequence` by head `sequence + 1` holding everything offered since. The caller
   * is the operator's clock (or its explicit urgent path), never an issuance. Safe to repeat: the batch is fixed
   * before the journal is blocked, and only the exact same successor can resume or be read again once it is final.
   */
  async function publish(sequence:number) {
    check(Number.isSafeInteger(sequence) && sequence>=1);
    const previous=await journal.readFinalizedHead(issuer);
    const rows=await histories();
    let batch=await readBatch(sequence);
    const done=!!batch && previous?.head.sequence===sequence+1;
    if(previous && !done) {
      check(previous.head.sequence===sequence);
      restoreCredentialStatusSlots(previous.head,rows);
    }
    let state:Map<string,History>, touched:Set<string>;
    if(!batch) {
      check(previous);
      // KEPT PROPERTY (`validIssuerInventory`): the only empty head any reader admits is the enrollment head. An
      // issuer that has never issued therefore has no successor to publish, and its intake stays open. The first
      // act after the first issuance is the first one that runs.
      if(rows.length===0 && !(await vault.livePrefix(owner,intakePrefix(sequence)+'origin:')).length)return null;
      // Close the intake, then read it. An offer made after this point fails and goes to the next sequence.
      await immutable(closingKey(sequence),{issuer,sequence});
      const chosen=await resolve(rows,await intake(sequence));
      await immutable(batchKey(sequence),{type:'IssuerScheduledBatchV1',issuer,sequence,refused:chosen.refused,
        items:chosen.accepted.map(({resource,data})=>({resource,digest:digest(data) as Hex32}))} satisfies Batch);
      batch=await readBatch(sequence);
      check(batch);
    }
    {
      // Always from the kept batch, so a competing caller and a retry reach the same successor.
      const items:Item[]=[];
      for(const {resource,digest:expected} of batch.items) {
        const data=await readIntake(resource,sequence);
        check(data && digest(data)===expected);
        items.push({resource,data});
      }
      const resolved=await resolve(rows,items);
      check(resolved.refused.length===0);
      ({state,touched}=resolved);
    }
    const all=[...state.values()];
    for(const row of all)pair(row.slots as Pair);
    const head=credentialStatusHead(issuer,sequence+1,all);
    const operation=digest({type:'IssuerScheduledPublicationV1',batch,head}) as Hex32;
    const call=statusCommitmentCall(profile,head);
    const result={operation,head,call,items:batch.items.length,refused:batch.refused};
    if(done) {
      check(same(previous!.head,head));
      return result;
    }
    if(!previous)check(await journal.pending(operation,sequence));
    // Block publication before the first write. Only this exact batch and
    // complete successor can recover from an interrupted act.
    await journal.begin(operation,sequence,call.commitment);
    for(const id of [...touched].sort())await bring(state.get(id)!);
    check(same(credentialStatusHead(issuer,sequence+1,await histories()),head));
    return result;
  }

  /**
   * May this credential be delivered now? Only against the head whose public observation is confirmed and still
   * fresh (`readLatestConfirmedHead`: the journal's own limits, nothing longer), and only when its reserved slots
   * read "valid" in the lists published for that head: inside the fixed range every list covers, and either unused
   * by that inventory (an unused entry is published as valid) with this credential kept in the open intake, or held
   * by this credential in the valid state with no command waiting. A missing private record, a suspended or revoked credential, a head in
   * the middle of an act, or a stale observation is a refusal. It asks no observer and writes nothing.
   */
  async function covers(credentialDigest:Hex32,slots:Pair) {
    check(hash(credentialDigest));
    pair(slots);
    const confirmed=await journal.readLatestConfirmedHead(issuer);
    check(confirmed);
    const rows=await histories();
    const used=restoreCredentialStatusSlots(confirmed.head,rows);
    const own=rows.find(h=>h.credentialDigest===credentialDigest);
    if(own)check(same({slots:own.slots},{slots}));
    else {
      const kept=await readIntake(intakePrefix(confirmed.head.sequence)+'origin:'+credentialDigest,confirmed.head.sequence);
      check(kept?.kind==='origin' && kept.origin.credentialDigest===credentialDigest && same({slots:kept.origin.slots},{slots}));
    }
    for(const slot of slots) {
      const hit=used.find(u=>u.list===slot.list && u.index===slot.index);
      check(own ? hit?.status==='valid' : !hit);
    }
    // A suspension or revocation already kept for the next act: the lists still read valid, the issuer does not.
    check(!(await intake(confirmed.head.sequence)).some(item=>item.data.kind==='command' &&
      item.data.command.credentialDigest===credentialDigest));
    check(options.now()<confirmed.freshUntilMs);
    return {receiptDigest:confirmed.receiptDigest,sequence:confirmed.head.sequence,freshUntilMs:confirmed.freshUntilMs};
  }

  return {
    reserve,enqueue,defer,publish,covers,
    async finalize(operation:Hex32,head:CredentialStatusHeadV1) {
      const proposed=structuredClone(head);
      restoreCredentialStatusSlots(proposed,await histories());
      await journal.finalize(operation,proposed);
    },
    confirm:journal.confirm,readConfirmedHead:journal.readConfirmedHead,
  };
}
