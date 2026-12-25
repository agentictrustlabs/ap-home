// Private Connect issuer port. Only the authorized issuer harness can construct
// this object. Neither the browser nor a generic vault write can choose a grant.
import {
  allocateStatusListIndex, commitCredentialStatus, credentialDigestOf as digest,
  credentialStatusHead, MIN_STATUS_LIST_ENTRIES, restoreCredentialStatusSlots,
  type CredentialStatusCommand, type CredentialStatusHeadV1, type CredentialStatusHistoryV1,
  type CredentialStatusOrigin, type CredentialStatusPorts, type Hex32,
} from '@agenticprimitives/verifiable-credentials';
import { VaultRevConflictError } from './db.js';
import { issuerStatusStore, PUBLICATION_RECORD_PREFIX } from './credential-status-store.js';
import { createPublicationJournal, statusCommitmentCall, type JournalOptions } from './issuer-publication-journal.js';
import { VAULT_RECORD_PREFIX, type DemoVault } from './vault.js';

type Allocation = { issuer: string; operation: Hex32; policyDigest: Hex32 };
type Pair = CredentialStatusOrigin['slots'];
type Mutation = CredentialStatusOrigin | CredentialStatusCommand;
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
    check(current);
    const inventory=await histories();
    const used=restoreCredentialStatusSlots(current.head,inventory);
    const slots=[];
    for(const list of facets) {
      const occupied=new Set(used.filter(s=>s.list===list).map(s=>s.index));
      const index=await allocateStatusListIndex({maxAttempts:128,isAllocated:async i=>{
        if(occupied.has(i))return true;
        // The unique insert is the claim. Never recycle an abandoned slot,
        // even if a competing retry won the operation or the process stopped.
        return !await immutable(slotKey(list,i),input);
      }});
      slots.push({list,index});
    }
    check(options.now()<current.freshUntilMs && await authorizeReservation(input)===true);
    await immutable(reservationKey(operation),{...input,slots});
    const winner=await readReservation(input);
    check(winner);
    return winner;
  }

  async function write(input:Mutation, sequence:number, reservation?:Hex32) {
    const request=structuredClone(input);
    check(request.issuer===issuer && Number.isSafeInteger(sequence) && sequence>=1);
    if(!('action' in request)) {
      check(reservation && hash(reservation));
      const allocation=Object.freeze({issuer,operation:reservation,policyDigest:request.policyDigest});
      check(await authorizeReservation(allocation)===true);
      const slots=await readReservation(allocation);
      check(slots && digest({slots})===digest({slots:request.slots}));
    }
    const previous=await journal.readFinalizedHead(issuer);
    const rows=await histories();
    if(previous) {
      check(previous.head.sequence===sequence);
      restoreCredentialStatusSlots(previous.head,rows);
    }
    for(const row of rows)pair(row.slots);
    const proposal=(next:CredentialStatusHistoryV1)=>{
      pair(next.slots);
      const all=rows.filter(h=>h.credentialDigest!==next.credentialDigest).concat(next);
      const head=credentialStatusHead(issuer,sequence+1,all);
      const operation=digest({type:'IssuerStatusMutationV1',request,head});
      return {operation,head,call:statusCommitmentCall(profile,head)};
    };
    let prepared:ReturnType<typeof proposal>|undefined;
    const result=await commitCredentialStatus({
      authorize:authorizeStatus,
      async load(id) {
        const snapshot=await store.load(id);
        const prior=rows.find(h=>h.credentialDigest===id);
        check(prior ? !!snapshot.history && digest(prior)===digest(snapshot.history) : snapshot.history===null);
        return {...snapshot,async commit(next) {
          prepared=proposal(next);
          if(!previous)check(await journal.pending(prepared.operation,sequence));
          // Block publication before the write. Only this exact request and
          // complete successor can recover from an interrupted submission.
          await journal.begin(prepared.operation,sequence,prepared.call.commitment);
          return snapshot.commit(next);
        }};
      },
    },request);
    if(result.outcome==='refused')return result;
    if(result.outcome==='duplicate') {
      if(previous)return {...result,publication:'unchanged' as const};
      const stored=rows.find(h=>h.credentialDigest===request.credentialDigest);
      check(stored);
      prepared=proposal(stored);
      check(await journal.pending(prepared.operation,sequence));
      await journal.begin(prepared.operation,sequence,prepared.call.commitment);
    }
    check(prepared && digest(credentialStatusHead(issuer,sequence+1,await histories()))===digest(prepared.head));
    return {...result,publication:'pending' as const,...prepared};
  }

  return {
    reserve,
    initialize:(operation:Hex32,origin:CredentialStatusOrigin,sequence:number)=>write(origin,sequence,operation),
    change:(command:CredentialStatusCommand,sequence:number)=>write(command,sequence),
    async finalize(operation:Hex32,head:CredentialStatusHeadV1) {
      const proposed=structuredClone(head);
      restoreCredentialStatusSlots(proposed,await histories());
      await journal.finalize(operation,proposed);
    },
    confirm:journal.confirm,readConfirmedHead:journal.readConfirmedHead,
  };
}
