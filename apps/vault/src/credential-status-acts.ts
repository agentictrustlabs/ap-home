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
  type CredentialStatusOrigin, type CredentialStatusPorts, type CredentialStatusValue, type Hex32,
} from '@agenticprimitives/verifiable-credentials';
import { VaultRevConflictError } from './db.js';
import { type KeyAhead, eachInOrder, issuerStatusResources, issuerStatusStore, PUBLICATION_RECORD_PREFIX, sealedRecords } from './credential-status-store.js';
import { createPublicationJournal, statusCommitmentCall, type JournalOptions } from './issuer-publication-journal.js';
import { VAULT_RECORD_PREFIX, type DemoVault, type StoredVaultRecord } from './vault.js';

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
  vault: Pick<DemoVault,'readStored'|'writeGuarded'|'livePrefix'|'page'> & KeyAhead;
  /** Ordered, operator-pinned Connect keys. Each facet has an independent list. */
  facets: readonly [string,string];
  authorizeReservation(input: Allocation): Promise<boolean>;
  authorizeInventory(issuer:string): Promise<boolean>;
  authorizeStatus: CredentialStatusPorts['authorize'];
  /** Counts by fixed name, for the operator's log. */
  count?(name:'inventory_replays'|'inventory_reused'|'inventory_shared'|'inventory_kept'):void;
  /** The proofs the issuer's clock keeps (`ProvenPart`), for an isolate that has not proven this head itself. */
  proofs?:{ read(head:string,credentialDigest:Hex32,slots:readonly string[]):Promise<ProvenPart|null> };
  /** The clock only: a proof just made, to keep. */
  proven?(head:string,inventory:ProvenInventory):void;
}
/** The issuance record `enqueue` keeps itself, so its writes and its checks can overlap (spec 466 §2). */
export interface IssuanceToKeep {
  /** The `ap.issuance.v1` record. Its digest must be the origin's `issuanceDigest`. */
  record:object;
  /** Nothing is written before this settles: the caller's own earlier record. A rejection is a refusal. */
  after?:Promise<unknown>;
  /** The credential was signed in this request, so the record is most likely absent: write first, read on conflict. */
  fresh?:boolean;
}

/**
 * THE INVENTORY OF A CONFIRMED HEAD, REPLAYED ONCE PER HEAD IN AN ISOLATE (spec 466 §2).
 *
 * Why a result may be reused. `restoreCredentialStatusSlots(head, rows)` answers only when the rows it is given
 * recompute `head.inventoryDigest`, a SHA-256 over the issuer, the sequence and, for every credential, the hash of its
 * whole history (its origin with its slots, and each event chained to the one before). So the slots and states it
 * returns are determined by the head: any other set of rows that passed for the same digest would be a collision.
 * Replaying the rows again for the SAME digest can only give this answer or refuse. The head itself is never taken
 * from here: each delivery reads the journal, finality and the observation anew and looks up the exact issuer,
 * sequence, count and digest it was just given. Any other digest is replayed from the vault.
 *
 * What the second replay did besides: notice that a row was damaged or removed AFTER the first one. That is not an
 * input to whether this credential reads "valid" in the lists published for this head, and every scheduled act still
 * replays the rows. A status command and a list publication may start from the head's kept copy (`keptRows`). The delivered credential's OWN records are read live each time
 * (`covers`), and so is the open intake with every command that waits.
 *
 * Only a completed, verified result is kept. Two heads: the current one and the one it replaced.
 */
type Inventory = { slots:Map<string,CredentialStatusValue>; credentials:Map<string,{ slots:Pair; history:string }> };
export const MAX_KEPT_INVENTORIES = 2;
const inventories = new Map<string,Inventory>();
/** A whole proof in a form that can be stored. */
export interface ProvenInventory { slots:[string,CredentialStatusValue][]; credentials:[string,{ slots:Pair; history:string }][] }
/**
 * What a delivery needs of a head's proof: this credential's entry (null when the head does not hold it), and the
 * state of each slot asked about (null when the head does not hold it). The issuer's clock makes the proof in every
 * act, before that head can be confirmed, and answers under the head's exact key or not at all. It is a cache of a
 * result the head determines: without an answer the delivery replays the rows itself.
 */
export interface ProvenPart { own:{ slots:Pair; history:string }|null; states:(CredentialStatusValue|null)[] }
const partOf=(i:Inventory,credentialDigest:string,slots:readonly string[]):ProvenPart=>
  ({own:i.credentials.get(credentialDigest)??null,states:slots.map(s=>i.slots.get(s)??null)});
export const provenPart=(kept:ProvenInventory,credentialDigest:string,slots:readonly string[]):ProvenPart=>
  partOf({slots:new Map(kept.slots),credentials:new Map(kept.credentials)},credentialDigest,slots);
/** What a new isolate starts with: nothing kept. */
export const forgetInventories = () => inventories.clear();
const inventoryKey = (h:CredentialStatusHeadV1) => [h.issuer,h.sequence,h.count,h.inventoryDigest].join(' ');
const slotId = (s:{ list:string; index:number }) => s.list+'/'+s.index;

function check(value:unknown): asserts value {
  if (!value) throw Error('issuer_status_refused');
}
/** Await it later without an unhandled rejection now. */
const quiet=<T>(p:Promise<T>)=>{p.catch(()=>{});return p;};
const hash=(h:unknown)=>typeof h==='string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(h);
const prefix=VAULT_RECORD_PREFIX+PUBLICATION_RECORD_PREFIX;
/** Where the whole inventory of a head is kept: `<prefix><sequence>:<inventory digest>:<part>`. */
export const INVENTORY_PREFIX=prefix+'inventory:';
/** How many histories one kept part holds. A history is under 2 KB, so a part stays well inside one database row. */
export const PART_ROWS=400;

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
  /**
   * THE INVENTORY OF A HEAD, KEPT WHOLE (spec 466 L53). Opening every credential's records takes one key-service call per
   * record: 6 s at 165 credentials, for every status command, every act and every list, and longer with each person.
   * The act that makes a head keeps its histories together, sealed in the issuer's own vault, in parts of `PART_ROWS`.
   *
   * It is not trusted for being there. `restore` recomputes the head's inventory digest from these rows, and the head
   * is the one the chain carries: rows that are not that head's inventory are refused, and then, as when none are
   * kept, the records themselves are replayed. The scheduled act always replays the records, so a record damaged or
   * removed on its own is still met there, once a period. A delivery never starts from this copy (`covers`).
   */
  const keptUnder=(h:CredentialStatusHeadV1)=>INVENTORY_PREFIX+h.sequence+':'+h.inventoryDigest+':';
  async function keptRows(head:CredentialStatusHeadV1):Promise<readonly History[]|null> {
    check(await authorizeInventory(issuer)===true);
    try {
      const parts=await sealedRecords(vault,owner,keptUnder(head));
      if(!parts.length)return null;
      const rows=(await eachInOrder(parts,async row=>(await row.open()).data as { rows:History[] })).flatMap(p=>p.rows);
      restore(head,rows);
      options.count?.('inventory_kept');
      return rows;
    } catch { options.said?.('inventory_copy_refused'); return null; }
  }
  /** Rows proven for this head: the kept ones, or the records replayed. */
  async function rowsOf(head:CredentialStatusHeadV1):Promise<readonly History[]> {
    const kept=await keptRows(head);
    if(kept)return kept;
    const rows=await histories();
    restore(head,rows);
    return rows;
  }
  /** Keep the rows `restore` just proved for this head. It is a copy: failing to keep it changes nothing. */
  async function keepRows(head:CredentialStatusHeadV1,rows:readonly History[]) {
    const parts=Array.from({length:Math.ceil(rows.length/PART_ROWS)},(_,i)=>rows.slice(i*PART_ROWS,(i+1)*PART_ROWS));
    await Promise.all(parts.map((part,i)=>vault.writeGuarded(owner,keptUnder(head)+String(i).padStart(4,'0'),
      {type:'IssuerInventoryCopyV1',rows:part},{expectRev:-1}))).catch(()=>options.said?.('inventory_copy_not_kept'));
  }
  /** What this act just wrote and read back, for its own `finalize`. */
  let made:{ key:string; rows:readonly History[] }|undefined;
  /** The slots these rows prove for this head, or a throw. The proven result is kept for deliveries under this head. */
  function restore(head:CredentialStatusHeadV1,rows:readonly History[]):Inventory {
    const proven=restoreCredentialStatusSlots(head,rows);
    const kept:Inventory={slots:new Map(proven.map(s=>[slotId(s),s.status])),
      credentials:new Map(rows.map(h=>[h.credentialDigest,{slots:structuredClone(h.slots) as Pair,history:digest(h)}]))};
    const key=inventoryKey(head);
    inventories.delete(key);
    inventories.set(key,kept);
    while(inventories.size>MAX_KEPT_INVENTORIES)inventories.delete(inventories.keys().next().value!);
    options.proven?.(key,{slots:[...kept.slots],credentials:[...kept.credentials]});
    return kept;
  }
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
  /** The reservation and its two slot records. `expected` only lets the slot records be read beside it. */
  async function readReservation(input:Allocation,expected?:Pair) {
    const readSlot=({list,index}:{list:string;index:number})=>vault.readStored(owner,slotKey(list,index));
    const early=new Map((expected??[]).map(s=>[slotId(s),quiet(readSlot(s))]));
    const row=await vault.readStored(owner,reservationKey(input.operation));
    if(!row)return null;
    const r=row.data as Allocation & {slots:Pair};
    check(!row.deleted && row.rev===0 && r?.issuer===issuer && r.operation===input.operation &&
      r.policyDigest===input.policyDigest);
    pair(r.slots);
    for(const slot of await Promise.all(r.slots.map(s=>early.get(slotId(s))??readSlot(s))))
      check(slot && !slot.deleted && slot.rev===0 && digest(slot.data as object)===digest(input));
    return r.slots;
  }

  /** `after`: nothing is claimed or returned before it settles (the caller's own acceptance); a rejection is a
   *  refusal. The reads run beside it. */
  async function reserve(operation:Hex32,policyDigest:Hex32,after?:Promise<unknown>) {
    const input=Object.freeze({issuer,operation,policyDigest});
    check(hash(operation) && hash(policyDigest));
    // The first index each list will try is drawn now, so the data keys of the three records are ready when the claim
    // is allowed (spec 466 L51). Drawing is not claiming: only the unique insert below claims an index.
    const draw=()=>globalThis.crypto.getRandomValues(new Uint32Array(1))[0]!;
    const drawn=facets.map(()=>draw());
    vault.keyAhead?.(owner,reservationKey(operation));
    facets.forEach((list,i)=>vault.keyAhead?.(owner,slotKey(list,drawn[i]!%MIN_STATUS_LIST_ENTRIES)));
    const [allowed,existing,current]=await Promise.all([authorizeReservation(input),readReservation(input),
      journal.readFinalizedHead(issuer)]);
    check(allowed===true);
    await after;
    if(existing)return existing;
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
    // The two lists are independent: their claims are made at the same time.
    const slots:Pair=await Promise.all(facets.map(async (list,at)=>{
      let first:number|undefined=drawn[at];
      const randomUint32=()=>{const r=first??draw();first=undefined;return r;};
      const index=await allocateStatusListIndex({maxAttempts:128,randomUint32,isAllocated:async i=>
        // The unique insert is the claim. Never recycle an abandoned slot,
        // even if a competing retry won the operation or the process stopped.
        !await immutable(slotKey(list,i),input)});
      return {list,index};
    }));
    pair(slots);
    check(options.now()<current.freshUntilMs && await authorizeReservation(input)===true);
    // Each of these three records was just created here by its unique insert, so what is stored is what was written.
    // Only a reservation another request made first has to be read.
    if(await immutable(reservationKey(operation),{...input,slots}))return slots;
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
    return row && intakeOf(resource,sequence,row);
  }
  function intakeOf(resource:string,sequence:number,row:StoredVaultRecord):Intake {
    const d=row.data as Intake;
    check(!row.deleted && row.rev===0 && d?.type==='IssuerStatusIntakeV1' && d.issuer===issuer && d.sequence===sequence &&
      (d.kind==='origin' ? resource===intakePrefix(sequence)+'origin:'+d.origin?.credentialDigest && hash(d.reservation)
        : d.kind==='command' && resource===intakePrefix(sequence)+'command:'+d.command?.operationId));
    return d;
  }
  /** `about`: only what bears on this one credential: its own origin, and every waiting command (a command's name does
   *  not say which credential it is about). Another credential's origin says nothing about this one, and opening them
   *  all made each delivery slower with every person who joined (spec 466 L51). */
  async function intake(sequence:number,about?:Hex32):Promise<Item[]> {
    check(await authorizeInventory(issuer)===true);
    const under=intakePrefix(sequence);
    const rows=(await sealedRecords(vault,owner,under)).filter(row=>!about ||
      !row.resource.startsWith(under+'origin:') || row.resource===under+'origin:'+about);
    const items=await eachInOrder(rows,async row=>
      ({resource:row.resource,data:intakeOf(row.resource,sequence,await row.open())}));
    return items.sort((a,b)=>order(a.resource,b.resource));
  }
  /** Write into the intake of `sequence` only while no act has closed it: one statement, no window. */
  async function offer(resource:string,data:Intake) {
    try { await vault.writeGuarded(owner,resource,data,{expectRev:-1,guard:{resource:closingKey(data.sequence),rev:-1}}); return; }
    catch(e){if(!(e instanceof VaultRevConflictError))throw e;}
    // Something is there already, or the intake is closed. Only this exact item counts as kept.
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
   *
   * With `issuance` it also keeps the issued record, under the same unique insert. The reads run beside that write;
   * the origin is offered last, after every check has passed and the issued record is known to be stored.
   */
  async function enqueue(reservation:Hex32,origin:CredentialStatusOrigin,issuance?:IssuanceToKeep):Promise<'queued'|'published'> {
    const request=structuredClone(origin);
    check(request.issuer===issuer && hash(reservation));
    const allocation=Object.freeze({issuer,operation:reservation,policyDigest:request.policyDigest});
    const initial=createCredentialStatusHistory(request);
    if(issuance)check(digest(issuance.record)===request.issuanceDigest);
    let offered:ReturnType<typeof sealedRecords>|undefined;
    if(issuance?.fresh)vault.keyAhead?.(owner,issuerStatusResources(request.credentialDigest).issued);
    const [allowed,slots,snapshot,current]=await Promise.all([authorizeReservation(allocation),
      readReservation(allocation,request.slots),issued(request,issuance),
      journal.readFinalizedHead(issuer,{beside:sequence=>
        {if(issuance?.fresh)vault.keyAhead?.(owner,intakePrefix(sequence)+'origin:'+request.credentialDigest);
        return (offered=quiet(sealedRecords(vault,owner,intakePrefix(sequence)))).catch(()=>{});}})]);
    check(allowed===true);
    check(slots && same({slots},{slots:request.slots}));
    check(snapshot.issuanceDigest===request.issuanceDigest);
    if(snapshot.history) {
      check(same({...snapshot.history,events:[]},initial));
      return 'published';
    }
    check(await authorizeStatus({request:structuredClone(request),priorDigest:null,nextDigest:digest(initial) as Hex32})==='authorized');
    check(current && options.now()<current.freshUntilMs && offered);
    const sequence=current.head.sequence;
    const resource=intakePrefix(sequence)+'origin:'+request.credentialDigest;
    const data:Intake={type:'IssuerStatusIntakeV1',issuer,sequence,kind:'origin',reservation,origin:request};
    const items=await offered, held=items.find(i=>i.resource===resource);
    if(held)check(same(intakeOf(resource,sequence,await held.open()),data));
    else {
      check(items.length<MAX_INTAKE);
      await offer(resource,data);
    }
    return 'queued';
  }
  /** The credential's issued record and history, after keeping the record if this call was given one to keep. */
  async function issued(origin:CredentialStatusOrigin,issuance?:IssuanceToKeep):Promise<Pick<Awaited<ReturnType<typeof store.load>>,'history'|'issuanceDigest'>> {
    const {resource,issued:key}=issuerStatusResources(origin.credentialDigest);
    if(!issuance)return store.load(origin.credentialDigest);
    if(!issuance.fresh) {
      try{return await store.load(origin.credentialDigest);}
      catch(e){if(!(e instanceof Error && e.message==='status_issuance_missing'))throw e;}
    }
    const history=quiet(vault.readStored(owner,resource));
    await issuance.after;
    // Created here just now: the stored record is this one, and a history can only follow it. Anything else is read
    // back whole, with every check.
    if(await immutable(key,issuance.record) && await history===null)return {history:null,issuanceDigest:origin.issuanceDigest};
    return store.load(origin.credentialDigest);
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
    const [rows,waiting]=await Promise.all([rowsOf(current.head),intake(sequence)]);
    const resource=intakePrefix(sequence)+'command:'+request.operationId;
    const data:Intake={type:'IssuerStatusIntakeV1',issuer,sequence,kind:'command',command:request};
    const queued=waiting.filter(item=>item.resource!==resource);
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
      if(have+1===target.events.length)return;
    }
  }

  /**
   * THE SCHEDULED ACT. Replace head `sequence` by head `sequence + 1` holding everything offered since. The caller
   * is the operator's clock (or its explicit urgent path), never an issuance. Safe to repeat: the batch is fixed
   * before the journal is blocked, and only the exact same successor can resume or be read again once it is final.
   *
   * `urgent` is the operator's suspension, reinstatement or revocation, which somebody waits for. It starts from the
   * inventory kept for the head it replaces, and reads back the records it changed. The scheduled act replays them all.
   */
  async function publish(sequence:number,{urgent=false}:{urgent?:boolean}={}) {
    check(Number.isSafeInteger(sequence) && sequence>=1);
    const from=quiet(journal.readFinalizedHead(issuer));
    const [previous,rows,held]=await Promise.all([from,
      from.then(p=>urgent && p?.head.sequence===sequence ? rowsOf(p.head) : histories()),readBatch(sequence)]);
    let batch=held;
    // The items of this sequence, read once: every one is immutable, and each is compared with the batch's digest.
    let offered:Item[]|undefined;
    const done=!!batch && previous?.head.sequence===sequence+1;
    if(previous && !done) {
      check(previous.head.sequence===sequence);
      restore(previous.head,rows);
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
      offered=await intake(sequence);
      const chosen=await resolve(rows,offered);
      const mine:Batch={type:'IssuerScheduledBatchV1',issuer,sequence,refused:chosen.refused,
        items:chosen.accepted.map(({resource,data})=>({resource,digest:digest(data) as Hex32}))};
      batch=await immutable(batchKey(sequence),mine) ? mine : await readBatch(sequence);
      check(batch);
    }
    {
      // Always from the kept batch, so a competing caller and a retry reach the same successor.
      const stored=new Map((offered??await intake(sequence)).map(item=>[item.resource,item]));
      const items=batch.items.map(({resource,digest:expected})=>{
        const item=stored.get(resource);
        check(item && digest(item.data)===expected);
        return item;
      });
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
    // Each credential has its own record and its own guarded writes; a retry brings the rest.
    await eachInOrder([...touched].sort(),id=>bring(state.get(id)!));
    const after=urgent ? await (async()=>{
      const read=new Map((await eachInOrder([...touched].sort(),async id=>(await store.load(id as Hex32)).history as unknown as History))
        .map(h=>[h.credentialDigest as string,h]));
      return all.map(h=>read.get(h.credentialDigest)??h);
    })() : await histories();
    check(same(credentialStatusHead(issuer,sequence+1,after),head));
    made={key:inventoryKey(head),rows:after};
    return result;
  }

  /**
   * May this credential be delivered now? Only against the head whose public observation is confirmed and still
   * fresh (`readLatestConfirmedHead`: the journal's own limits, nothing longer), and only when its reserved slots
   * read "valid" in the lists published for that head: inside the fixed range every list covers, and either unused
   * by that inventory (an unused entry is published as valid) with this credential kept in the open intake, or held
   * by this credential in the valid state with no command waiting. A missing private record, a suspended or revoked credential, a head in
   * the middle of an act, or a stale observation is a refusal. It asks no observer and writes nothing.
   *
   * `kept` is this request's own `enqueue`, when it runs beside this: the last reading of the journal and the reading
   * of the intake wait for it. The intake is always read live, and it is the last thing read before the answer.
   */
  async function covers(credentialDigest:Hex32,slots:Pair,kept?:Promise<unknown>) {
    check(hash(credentialDigest));
    pair(slots);
    let live:{ sequence:number; items:Promise<Item[]> }|undefined;
    const confirmed=await journal.readLatestConfirmedHead(issuer,{before:kept?.catch(()=>{}),beside:sequence=>{
      live={sequence,items:quiet(intake(sequence,credentialDigest))};
      return live.items.catch(()=>{});
    }});
    await kept;
    check(confirmed && live?.sequence===confirmed.head.sequence);
    const sequence=confirmed.head.sequence;
    let waiting=await live.items;
    const key=inventoryKey(confirmed.head), ids=slots.map(slotId), here=inventories.get(key);
    let part=here?partOf(here,credentialDigest,ids):await options.proofs?.read(key,credentialDigest,ids).catch(()=>null)??null;
    if(!part) {
      options.count?.('inventory_replays');
      part=partOf(restore(confirmed.head,await histories()),credentialDigest,ids);
      waiting=await intake(sequence,credentialDigest);
    } else {
      options.count?.(here?'inventory_reused':'inventory_shared');
      const known=part.own;
      if(known) {
        // Its own two records, live: still there, not withdrawn, and the history the head commits to.
        const [snapshot,items]=await Promise.all([store.load(credentialDigest),intake(sequence,credentialDigest)]);
        check(snapshot.history && digest(snapshot.history)===known.history);
        waiting=items;
      }
    }
    const own=part.own;
    if(own)check(same({slots:own.slots},{slots}));
    else {
      const kept=waiting.find(i=>i.resource===intakePrefix(sequence)+'origin:'+credentialDigest)?.data;
      check(kept?.kind==='origin' && kept.origin.credentialDigest===credentialDigest && same({slots:kept.origin.slots},{slots}));
    }
    check(part.states.length===slots.length);
    for(const hit of part.states) {
      check(own ? hit==='valid' : !hit);
    }
    // A suspension or revocation already kept for the next act: the lists still read valid, the issuer does not.
    check(!waiting.some(item=>item.data.kind==='command' &&
      item.data.command.credentialDigest===credentialDigest));
    check(options.now()<confirmed.freshUntilMs);
    return {receiptDigest:confirmed.receiptDigest,sequence:confirmed.head.sequence,freshUntilMs:confirmed.freshUntilMs};
  }

  /**
   * The clock, after a run: prove the confirmed head's inventory if no proof of it is kept (the first run after a
   * deploy, or a lost one). An act keeps its own. The proof is handed to `proven` by `restore`; a refusal keeps nothing.
   */
  async function prove(isKept:(head:string)=>Promise<boolean>):Promise<void> {
    const confirmed=await journal.readLatestConfirmedHead(issuer);
    if(confirmed && !await isKept(inventoryKey(confirmed.head)))restore(confirmed.head,await histories());
  }

  return {
    reserve,enqueue,defer,publish,covers,prove,
    /** The rows kept for this head, proven for it, or null. For the clock's lists. */
    keptRows,
    async finalize(operation:Hex32,head:CredentialStatusHeadV1) {
      const proposed=structuredClone(head);
      const rows=made?.key===inventoryKey(proposed) ? made.rows : await histories();
      restore(proposed,rows);
      await Promise.all([journal.finalize(operation,proposed),keepRows(proposed,rows)]);
    },
    confirm:journal.confirm,readConfirmedHead:journal.readConfirmedHead,
  };
}
