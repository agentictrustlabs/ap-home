// Spec 462 §6. This journal is private to the status act. The public cache
// cannot start, finish or confirm a mutation. Missing rows never mean "valid".
import { credentialStatusHead, credentialDigestOf, parseEip155Caip10, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { validIssuerInventory } from '@ap-home/shared/estate-issuer';
import { encodeFunctionData, parseAbi, type Address } from 'viem';
import { PUBLICATION_RECORD_PREFIX } from './credential-status-store.js';
import { VAULT_RECORD_PREFIX, type DemoVault } from './vault.js';
import type { IssuerStatusReceiptOptions } from './issuer-status-receipt.js';
import type { VaultStatusSourceOptions } from './issuer-status-projection.js';

type Head = Parameters<VaultStatusSourceOptions['restoreSlots']>[0];
type Snapshot = { block: bigint; blockHash: Hex32; commitment: Hex32; observedAtMs: number; freshUntilMs: number };
const publication = VAULT_RECORD_PREFIX + PUBLICATION_RECORD_PREFIX;
const zero = ('0x' + '0'.repeat(64)) as Hex32;
const hash = (h: unknown): h is Hex32 => typeof h === 'string' && /^0x[0-9a-f]{64}$/.test(h) && h !== zero;
const address = (a: unknown): a is Address => typeof a === 'string' && /^0x[0-9a-f]{40}$/i.test(a) && !/^0x0{40}$/i.test(a);
const profile = parseAbi([
  'function getBytes32Property(address agent, bytes32 predicate) view returns (bytes32)',
  'function setBytes32Property(address agent, bytes32 predicate, bytes32 value)',
]);

export { profile as statusProfileAbi };
export interface StatusProfile {
  chainId: number;
  issuer: Address;
  resolver: Address;
  /** A registered predicate dedicated to this publication. Pinned at enrollment. */
  predicate: Hex32;
}
function validate(pin: StatusProfile) {
  if (!address(pin.issuer) || !address(pin.resolver) || !hash(pin.predicate) ||
      !Number.isSafeInteger(pin.chainId) || pin.chainId < 1) throw Error('invalid_status_profile');
  return 'eip155:'+pin.chainId+':'+pin.issuer.toLowerCase();
}
function validateHead(pin: StatusProfile, value: Head): Head {
  if (!value || value.type !== 'CredentialStatusHeadV1' || value.issuer !== validate(pin) ||
      !Number.isSafeInteger(value.sequence) || value.sequence < 1 ||
      !hash(value.inventoryDigest) || !validIssuerInventory(value,credentialStatusHead)) throw Error('invalid_status_head');
  const { type, issuer, sequence, count, inventoryDigest } = value;
  return Object.freeze({type,issuer,sequence,count,inventoryDigest});
}

/** The issuer's authorized harness submits this call. No private history,
 * credential identifiers, list slots or number of credentials goes on chain. */
export function statusCommitmentCall(pin: StatusProfile, value: Head) {
  const head = validateHead(pin,value);
  const commitment = credentialDigestOf({type:'IssuerPublicationCommitmentV1',
    resolver:pin.resolver.toLowerCase(),predicate:pin.predicate,head});
  return {to:pin.resolver, value:0n, commitment, data:encodeFunctionData({
    abi:profile,functionName:'setBytes32Property',args:[pin.issuer,pin.predicate,commitment],
  })};
}

export interface ProfileReader {
  getChainId():Promise<number>;
  getBlock(input:{blockTag:'finalized' | 'latest'} | {blockNumber:bigint}):
    Promise<{number:bigint;hash:Hex32;timestamp:bigint}>;
  readContract(input:{address:Address;abi:typeof profile;functionName:'getBytes32Property';
    args:readonly [Address,Hex32];blockNumber:bigint}):Promise<Hex32>;
  /** A read made at every head, sent beside the head (verified-chain.ts). Optional: a reader without it asks after. */
  ahead?(read:{address:Address;abi:typeof profile;functionName:'getBytes32Property';args:readonly [Address,Hex32]}):void;
}

/** Read the latest and finalized state through the installation's approved
 * RPC. An unfinalized change, stale block, reorg or absent finality stops use. */
/**
 * One reading of the chain at a verified head. The reading is consistent or it is refused: the block it started at is
 * still canonical when it ends, and the commitment is the same at the head it ended on, whichever block that is.
 * A reading that was refused is made again, at most `readings` times in all. Each is the whole check from the start;
 * nothing from a refused reading is kept, and a state that is not final is refused every time.
 */
export function createStatusFinalityReader(config:StatusProfile, client:ProfileReader, now:()=>number, readings=3) {
  const pin = Object.freeze({...config});
  validate(pin);
  if (!Number.isSafeInteger(readings) || readings < 1 || readings > 5) throw Error('invalid_status_profile');
  client.ahead?.({address:pin.resolver,abi:profile,functionName:'getBytes32Property',args:[pin.issuer,pin.predicate]});
  const once = async (): Promise<Snapshot> => {
    // The chain id is asked beside the head and checked before anything is read at it.
    const [chainId,block,tip] = await Promise.all([client.getChainId(),client.getBlock({blockTag:'finalized'}),client.getBlock({blockTag:'latest'})]);
    if (chainId !== pin.chainId) throw Error('wrong_status_chain');
    if (!hash(block.hash) || !hash(tip.hash) || block.number < 0n || tip.number < block.number ||
        tip.timestamp < block.timestamp) throw Error('invalid_status_block');
    const at = (blockNumber:bigint) => client.readContract({address:pin.resolver,abi:profile,
      functionName:'getBytes32Property',args:[pin.issuer,pin.predicate],blockNumber});
    const [commitment,latest] = await Promise.all([at(block.number),at(tip.number)]);
    const [confirmed,again] = await Promise.all([client.getBlock({blockNumber:block.number}),client.getBlock({blockTag:'latest'})]);
    // A NEW BLOCK IS NOT A CHANGE (spec 466 L46). What this reading must exclude is a commitment that was replaced
    // while it was being made, not a chain that kept going: at one block a second a reading always spans a block, and
    // starting it again each time only made a faster chain slower. So when the head has moved on, the commitment is
    // read once more at that newer head and must be the same one. A head at the same height or below with another
    // hash is a reorganisation, and refused as before.
    const settled = again.hash === tip.hash || (hash(again.hash) && again.number > tip.number && await at(again.number) === commitment);
    const observedAtMs = now();
    const time = Number(block.timestamp)*1000;
    const freshUntilMs = time+300_000;
    if (!Number.isSafeInteger(time) || !Number.isSafeInteger(observedAtMs) || time > observedAtMs ||
        !Number.isSafeInteger(freshUntilMs) || observedAtMs >= freshUntilMs || Number(tip.timestamp)*1000 > observedAtMs ||
        confirmed.hash !== block.hash || !settled || latest !== commitment || (!hash(commitment) && commitment!==zero))
      throw Error('publication_not_final');
    return {block:block.number,blockHash:block.hash,commitment,observedAtMs,freshUntilMs};
  };
  return async (): Promise<Snapshot> => {
    for (let reading = 1; ; reading++) {
      try { return await once(); }
      catch (e) { if (reading >= readings || !(e instanceof Error) || e.message !== 'publication_not_final') throw e; }
    }
  };
}

type State = {
  type:'IssuerPublicationJournalV1'; issuer:string; operation:Hex32; pending:boolean;
  sequence:number; head:Head|null; planned?:Hex32; block:string; blockHash:Hex32; confirmation:Hex32|null;
};
export interface JournalOptions {
  vault:Pick<DemoVault,'readStored'|'writeGuarded'>;
  profile:StatusProfile;
  observerId:string;
  verifyObserver:IssuerStatusReceiptOptions['verifyObserver'];
  readFinal:()=>Promise<Snapshot>;
  now:()=>number;
  /** The enrollment grant is independent of the regular mutation grant. */
  authorize:(request:{issuer:string;resource:string;action:'read'|'enroll'|'begin'|'finalize'|'confirm';
    sequence:number; operation?:Hex32; commitment?:Hex32})=>Promise<boolean>;
  /** Why a head read answered null or a confirmation stopped: one fixed word (spec 466 L1). Never a stored value. */
  said?(word:string):void;
}
/** Steps a caller runs around the LAST journal read of a head read (spec 466 §2). Neither can change its answer. */
export interface HeadReadSteps {
  /** Waited for before the last read: what the caller needs settled first (its own private write). Must not reject. */
  before?:Promise<unknown>;
  /** Started together with the last read, for the sequence being confirmed. Must not reject. */
  beside?(sequence:number):Promise<unknown>;
}
export function createPublicationJournal(options:JournalOptions) {
  const {vault,authorize,readFinal,verifyObserver,now} = options;
  const pin = Object.freeze({...options.profile});
  const issuer = validate(pin), owner = pin.issuer.toLowerCase();
  const observerId=options.observerId;
  // The journal's own refusals carry fixed messages (`journal_*`, `receipt_*`); anything else is not repeated.
  const say=(e:unknown)=>{ try { options.said?.(e instanceof Error && /^(?:journal|receipt)_[a-z_]{1,40}$/.test(e.message) ? e.message : 'journal_read_failed'); } catch { /* a word decides nothing */ } };
  const stop=(word:string)=>{ say(Error(word)); return null; };
  const observer=parseEip155Caip10(observerId);
  if (!observer || !address(observer.address) || !Number.isSafeInteger(observer.chainId) || observer.chainId<=0 ||
      observer.address.toLowerCase()===owner || observerId!=='eip155:'+observer.chainId+':'+observer.address.toLowerCase())
    throw Error('invalid_observer');
  const resource = publication+'journal:'+pin.chainId;
  const digest = (head:Head|null)=>head ? statusCommitmentCall(pin,head).commitment : zero;
  const check = async (request:Omit<Parameters<typeof authorize>[0],'issuer'|'resource'>, key=resource) => {
    if (await authorize({issuer,resource:key,...request}) !== true) throw Error('journal_denied');
  };
  const load = async () => {
    await check({action:'read',sequence:0});
    const row = await vault.readStored(owner,resource);
    if (!row) return null;
    const s = row.data as State;
    if (row.deleted || s?.type!=='IssuerPublicationJournalV1' || s.issuer!==issuer || !hash(s.operation) ||
        (s.planned!==undefined && !hash(s.planned)) || typeof s.pending!=='boolean' || !Number.isSafeInteger(s.sequence) || s.sequence<0 ||
        (s.sequence===0 ? !s.pending || s.head!==null : !s.head || validateHead(pin,s.head).sequence!==s.sequence) ||
        !/^\d+$/.test(s.block) || !hash(s.blockHash) ||
        (s.confirmation!==null && (!hash(s.confirmation) || s.pending))) throw Error('journal_invalid');
    return {s,rev:row.rev};
  };
  function live(f:Snapshot) {
    const at=now();
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(f.observedAtMs) || !Number.isSafeInteger(f.freshUntilMs) ||
        f.observedAtMs>at || at>=f.freshUntilMs || f.freshUntilMs-f.observedAtMs>300000 ||
        f.block<0n || !hash(f.blockHash)) throw Error('journal_finality_stale');
  }
  const matches = (f:Snapshot, s:State, head:Head|null=s.head) => {
    live(f);
    if (f.block<BigInt(s.block) || (f.block===BigInt(s.block) && s.blockHash!==f.blockHash) ||
        f.commitment!==digest(head)) throw Error('journal_conflict');
  };
  async function observation(receiptDigest:Hex32,sequence:number) {
    await check({action:'read',sequence},publication+receiptDigest);
    const record=await vault.readStored(owner,publication+receiptDigest);
    const data=record?.data as {receipt?:Record<string,unknown>;observerId?:string;observerRef?:string};
    const receipt=data?.receipt;
    if (!record || record.deleted || record.rev!==0 || data?.observerId!==observerId ||
        !/^sha256:[0-9a-f]{64}$/.test(data?.observerRef??'') || receipt?.type!=='IssuerStatusReadbackV1' ||
        receipt.issuer!==issuer || receipt.sequence!==sequence || credentialDigestOf(receipt)!==receiptDigest ||
        typeof receipt.observedAtMs!=='number' || typeof receipt.expiresAt!=='number' ||
        !Number.isSafeInteger(receipt.observedAtMs) || !Number.isSafeInteger(receipt.expiresAt*1000))
      throw Error('receipt_unconfirmed');
    const live=await verifyObserver(Object.freeze({issuer,observerId,sequence,receiptDigest}));
    const at=now();
    if (live?.authenticated!==true || live.independent!==true || live.finalized!==true || live.pending!==false ||
        live.issuer!==issuer || live.sequence!==sequence || live.receiptDigest!==receiptDigest ||
        live.observerId!==observerId || live.observerRef!==data.observerRef ||
        !Number.isSafeInteger(live.observedAtMs) || !Number.isSafeInteger(live.freshUntilMs) ||
        live.observedAtMs<receipt.observedAtMs || live.observedAtMs>at ||
        live.freshUntilMs-live.observedAtMs>300000) throw Error('receipt_unconfirmed');
    const deadline=Math.min(live.freshUntilMs,receipt.observedAtMs+300000,receipt.expiresAt*1000);
    if (!Number.isSafeInteger(at) || at<receipt.observedAtMs || at>=deadline) throw Error('receipt_stale');
    return deadline;
  }
  // THE SAME READ, MADE AGAIN (spec 466 §3.1). A head read compares the journal before and after its finality
  // reading, and the clock writes a confirmation into the journal on every tick. A read that straddles that write is
  // refused, which says nothing against the head: an issuance that asked at that moment stayed pending until its
  // caller asked again. That one refusal is answered by making the whole read again, at most `HEAD_READS` times in
  // all. Nothing of the refused read is kept: the journal, the observation and finality are all read anew, so a
  // journal that moved because an act began is `journal_pending` on the second read.
  const HEAD_READS = 3;
  const current = async (account:string,expected:Hex32|null=null,steps:HeadReadSteps={},first?:Awaited<ReturnType<typeof load>>) => {
    if (account!==issuer) return null;
    try {
      for (let reading=1; ; reading++) {
        const r=reading===1 && first ? first : await load();
        if (!r || r.s.pending || !r.s.head) return stop('journal_pending');
        if (expected!==null && expected!==r.s.confirmation) return stop('journal_not_confirmed');
        const deadline=expected ? await observation(expected,r.s.sequence) : Infinity;
        // The finality reader says its own word when it refuses; it is not said twice.
        let f:Snapshot;
        try { f=await readFinal(); } catch { return null; }
        await steps.before;
        const [last]=await Promise.all([load(),steps.beside?.(r.s.sequence)]);
        if (!last || last.rev!==r.rev) {
          if (reading<HEAD_READS) continue;
          return stop('journal_moved');
        }
        if (now()>=deadline) return stop('receipt_stale');
        matches(f,r.s);
        return {head:validateHead(pin,r.s.head),authenticated:true,finalized:true,pending:false,
          observedAtMs:f.observedAtMs,freshUntilMs:Math.min(f.freshUntilMs,deadline)};
      }
    } catch (e) { say(e); return null; }
  };
  return {
    /** Persist before running commitCredentialStatus. Interrupted operations
     * remain unavailable across restarts until the SAME act is reconciled. */
    async begin(operation:Hex32, expectedSequence:number, planned?:Hex32) {
      if (planned!==undefined && !hash(planned)) throw Error('journal_input');
      if (!hash(operation) || !Number.isSafeInteger(expectedSequence) || expectedSequence<0) throw Error('journal_input');
      const r=await load();
      if ((r?.s.sequence??0)!==expectedSequence) throw Error('journal_conflict');
      const action=expectedSequence===0?'enroll':'begin';
      await check({action,operation,sequence:expectedSequence,...(planned?{commitment:planned}:{})});
      if (r?.s.pending) {
        if (operation!==r.s.operation || planned!==r.s.planned) throw Error('journal_busy');
        return 'pending' as const;
      }
      if (r?.s.operation===operation) throw Error('journal_duplicate');
      const f=await readFinal();
      live(f);
      if (r) matches(f,r.s);
      else if (f.commitment!==zero) throw Error('journal_missing');
      const next:State={type:'IssuerPublicationJournalV1',issuer,sequence:expectedSequence,operation,pending:true,...(planned?{planned}:{}),
        head:r?.s.head??null,block:String(f.block),blockHash:f.blockHash,confirmation:null};
      await check({action,operation,sequence:expectedSequence,...(planned?{commitment:planned}:{})});
      live(f);
      await vault.writeGuarded(owner,resource,next,{expectRev:r?.rev??-1});
      return 'started' as const;
    },
    async finalize(operation:Hex32, proposed:Head) {
      const head=validateHead(pin,proposed);
      const r=await load();
      if (!r || operation!==r.s.operation || (r.s.planned && r.s.planned!==digest(head))) throw Error('journal_conflict');
      if (!r.s.pending) {
        if (!r.s.planned || digest(r.s.head)!==digest(head)) throw Error('journal_conflict');
        const f=await readFinal();
        matches(f,r.s);
        await check({action:'finalize',operation,sequence:head.sequence,commitment:f.commitment});
        live(f);
        return;
      }
      if (head.sequence!==r.s.sequence+1) throw Error('journal_conflict');
      const f=await readFinal();
      matches(f,r.s,head);
      if (f.block<=BigInt(r.s.block)) throw Error('journal_not_advanced');
      await check({action:'finalize',operation,sequence:head.sequence,commitment:f.commitment});
      live(f);
      const next:State={...r.s,pending:false,sequence:head.sequence,head,block:String(f.block),blockHash:f.blockHash};
      await vault.writeGuarded(owner,resource,next,{expectRev:r.rev});
    },
    readFinalizedHead:(account:string,steps?:HeadReadSteps)=>current(account,null,steps),
    // Only the pending operation that bound this exact successor can resume.
    // This is never a head for verification or release.
    async pending(operation: Hex32, sequence: number) {
      const row = await load();
      return !!row?.s.pending && row.s.sequence === sequence && row.s.operation === operation;
    },
    /** A separate observer's vault record is required before completion. */
    async confirm(receiptDigest:Hex32) {
      if (!hash(receiptDigest)) throw Error('invalid_confirmation');
      // `own` is true while a port that says its own word is running (the finality reader, the guarded write).
      let own=false;
      try {
        const r=await load();
        if (!r || r.s.pending || !r.s.head) throw Error('journal_pending');
        const sequence=r.s.sequence;
        const deadline=await observation(receiptDigest,sequence);
        own=true;
        const f=await readFinal();
        own=false;
        await check({action:'confirm',operation:r.s.operation,sequence,commitment:f.commitment});
        matches(f,r.s);
        if (now()>=deadline) throw Error('receipt_stale');
        if (r.s.confirmation!==receiptDigest) {
          own=true;
          try { await vault.writeGuarded(owner,resource,{...r.s,confirmation:receiptDigest},{expectRev:r.rev}); }
          catch (e) { say(Error('journal_write_refused')); throw e; }
        }
      } catch (e) {
        if (!own) say(e);
        throw e;
      }
    },
    // Different renewals can share a sequence. Bind each decision to the
    // exact independently observed publication supplied by the verifier.
    readConfirmedHead:(account:string,receiptDigest:Hex32)=>
      hash(receiptDigest) ? current(account,receiptDigest) : Promise.resolve(null),
    /** The current head under the observation last confirmed for it (spec 465 §6.2.0), with that receipt's digest.
     * The same checks and the same limits as `readConfirmedHead`: null while an act is pending, the head has no
     * confirmation, finality is stale or the retained observation has aged out. Nothing here asks the observer. */
    async readLatestConfirmedHead(account:string,steps?:HeadReadSteps) {
      try {
        // The confirmation is read here and compared again inside `current`. A tick that confirms a new reading
        // between the two is the same benign move: the read is made again with the confirmation as it now stands.
        for (let reading=1; ; reading++) {
          const row=await load(), receiptDigest=row?.s.confirmation;
          if (!hash(receiptDigest)) return null;
          // The row just read is the "before" of the comparison `current` makes: it is not read a second time.
          const head=await current(account,receiptDigest,steps,row);
          if (head) return {...head,receiptDigest};
          const after=(await load())?.s.confirmation;
          if (reading>=HEAD_READS || after===receiptDigest) return null;
        }
      } catch { return null; }
    },
  };
}
