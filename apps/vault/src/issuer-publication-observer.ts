// Spec 462 §6. Only the configured peer's contract can acknowledge a receipt.
// The witness stays with the peer. The issuer retains its content reference.
import { classifyAccountCode, ERC1271_MAGIC_VALUE } from '@agenticprimitives/types';
import { credentialDigestOf, parseEip155Caip10, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { parseAbi, type Address, type Hex } from 'viem';
import type { createPublicationJournal, ProfileReader } from './issuer-publication-journal.js';
import type { IssuerStatusReceiptOptions } from './issuer-status-receipt.js';

type Verify = IssuerStatusReceiptOptions['verifyObserver'];
type Binding = Parameters<Verify>[0];
export type PublicationObservation = Binding & {
  type:'IssuerPublicationObservationV1'; observedAtMs:number; freshUntilMs:number;
};

const erc1271 = parseAbi(['function isValidSignature(bytes32 digest, bytes signature) view returns (bytes4)']);
const maxAgeMs = 300_000;
const hash = (s:unknown):s is Hex32 => typeof s==='string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(s);
const time = (n:unknown):n is number => Number.isSafeInteger(n) && Number(n)>=0;
const account = (id:string)=>{
  const parsed = typeof id==='string' && parseEip155Caip10(id);
  if (!parsed || !Number.isSafeInteger(parsed.chainId) || parsed.chainId<1 || /^0x0{39}[01]$/i.test(parsed.address) ||
      id!=='eip155:'+parsed.chainId+':'+parsed.address.toLowerCase()) throw Error('invalid_observer_installation');
  return parsed;
};

export interface PublicationObserverOptions {
  issuer:string;
  observerId:string;
  now():number;
  /** Operator-provisioned verifier chain. A witness never supplies its RPC, account or block. */
  chain:Pick<ProfileReader,'getChainId'|'getBlock'> & {
    getCode(input:{address:Address;blockNumber:bigint}):Promise<Hex|undefined>;
    readContract(input:{address:Address;abi:typeof erc1271;functionName:'isValidSignature';
      args:readonly [Hex32,Hex];blockNumber:bigint}):Promise<unknown>;
  };
  readFinalizedHead:ReturnType<typeof createPublicationJournal>['readFinalizedHead'];
  readObservation(binding:Binding):Promise<unknown>;
  /** Why a verification answered null: one fixed word per failed step (spec 466 L1). Never a value from the witness,
   *  the chain or the request. The answer is null either way; this is for the operator's status read. */
  said?(word:string):void;
  /** How long one step took, in ms, for the operator's log (spec 466 L11). A step name and a number, nothing else. */
  timed?(step:'witness_read'|'commons_head'|'commons_signature'|'town_head'|'commons_exit',ms:number):void;
}

/** Every word the verifier can say. A refusal is exactly one of these. */
export const WITNESS_REFUSALS = [
  'witness_request_invalid',   // the binding is not this installation's
  'witness_malformed',         // not the eight-member record
  'witness_for_another_head',  // issuer, observer, sequence or receipt digest differ from the binding
  'witness_dated_ahead',       // observed after this verifier's clock
  'witness_expired',           // past its own freshUntilMs when the verification started
  'witness_life_too_long',     // claims more than five minutes
  'commons_wrong_chain',
  'commons_head_invalid',      // the two verified heads are not a consistent pair
  'commons_head_ahead',        // the head's block time is after this verifier's clock
  'commons_head_stale',        // the head is five minutes old or more
  'commons_account_not_contract',
  'commons_signature_refused', // ERC-1271 did not answer the magic value
  'town_head_unavailable',     // the journal gave no final head (its own word says why)
  'town_head_moved',           // the head is not the witnessed sequence
  'commons_head_moved',        // a Commons block arrived during the verification
  'witness_aged_out',          // the verification ended past the freshness limit
  'witness_verifier_failed',   // a read threw
] as const;
export type WitnessRefusal = typeof WITNESS_REFUSALS[number];

function witness(input:unknown,binding:Binding,at:number):WitnessRefusal|{body:PublicationObservation;signature:Hex} {
  const record = input as PublicationObservation & {signature:Hex};
  if (!record || Object.getPrototypeOf(record)!==Object.prototype ||
      Reflect.ownKeys(record).length!==8 ||
      !['type','issuer','observerId','sequence','receiptDigest','observedAtMs','freshUntilMs','signature']
        .every(k=>Object.getOwnPropertyDescriptor(record,k)?.value!==undefined)) return 'witness_malformed';
  const {type,issuer,observerId,sequence,receiptDigest,observedAtMs,freshUntilMs,signature}=record;
  if (type!=='IssuerPublicationObservationV1' || !time(observedAtMs) || !time(freshUntilMs) || typeof signature!=='string' ||
      signature.length>8194 || !/^0x(?:[a-f0-9]{2})+$/i.test(signature)) return 'witness_malformed';
  if (issuer!==binding.issuer || observerId!==binding.observerId ||
      sequence!==binding.sequence || receiptDigest!==binding.receiptDigest) return 'witness_for_another_head';
  if (observedAtMs>at) return 'witness_dated_ahead';
  if (freshUntilMs<=at) return 'witness_expired';
  if (freshUntilMs-observedAtMs>maxAgeMs) return 'witness_life_too_long';
  const body:PublicationObservation={type,issuer,observerId,sequence,receiptDigest,observedAtMs,freshUntilMs};
  return {body,signature};
}

export function createPublicationObserver(options:PublicationObserverOptions):Verify {
  const {issuer,observerId,now,chain,readObservation,readFinalizedHead}=options;
  const owner=account(issuer), observer=account(observerId);
  if (owner.chainId===observer.chainId || owner.address===observer.address) throw Error('invalid_observer_installation');
  const address=observer.address;

  // This profile requires a deployed ERC-1271 account. EOA recovery and
  // EIP-7702 designators are outside the observer's installation contract.
  async function verifies(blockNumber:bigint,digest:Hex32,signature:Hex):Promise<WitnessRefusal|null> {
    const code=await chain.getCode({address,blockNumber});
    if (typeof code!=='string' || !/^0x(?:[0-9a-f]{2})+$/i.test(code) || classifyAccountCode(code)!=='contract') return 'commons_account_not_contract';
    const magic=await chain.readContract({address,abi:erc1271,functionName:'isValidSignature',args:[digest,signature],blockNumber});
    return typeof magic==='string' && magic.toLowerCase()===ERC1271_MAGIC_VALUE ? null : 'commons_signature_refused';
  }

  return async request=>{
    // Every refusal is null. `no` says the one fixed word for it first.
    const no=(word:WitnessRefusal)=>{ try { options.said?.(word); } catch { /* a word is never a reason to answer */ } return null; };
    let mark=0;
    const lap=(step:Parameters<NonNullable<PublicationObserverOptions['timed']>>[0])=>{
      try { const at=now(); if (mark) options.timed?.(step,at-mark); mark=at; } catch { /* timing decides nothing */ }
    };
    try {
      const {sequence,receiptDigest}=request;
      if (request.issuer!==issuer || request.observerId!==observerId || !Number.isSafeInteger(sequence) ||
          sequence<1 || !hash(receiptDigest)) return no('witness_request_invalid');
      const binding=Object.freeze({issuer,observerId,sequence,receiptDigest});
      mark=now();
      const value=await readObservation(binding);
      lap('witness_read');
      // No witness at all: the port that was asked says why (not bound, not current, none kept).
      if (value===null || value===undefined) return null;
      const started=now();
      const proof=witness(value,binding,started);
      if (!time(started)) return no('witness_verifier_failed');
      if (typeof proof==='string') return no(proof);
      if (await chain.getChainId()!==observer.chainId) return no('commons_wrong_chain');
      const {body,signature}=proof;
      const digest=credentialDigestOf(body);
      const [block,tip]=await Promise.all([chain.getBlock({blockTag:'finalized'}),chain.getBlock({blockTag:'latest'})]);
      lap('commons_head');
      const recorded=Number(block.timestamp)*1000;
      const latest=Number(tip.timestamp)*1000;
      if (!hash(block.hash) || !hash(tip.hash) || typeof block.number!=='bigint' || typeof tip.number!=='bigint' ||
          block.number<1n || tip.number<block.number || (block.number===tip.number && block.hash!==tip.hash) ||
          !time(recorded) || !time(latest) || recorded>latest) return no('commons_head_invalid');
      if (latest>started) return no('commons_head_ahead');
      if (started>=recorded+maxAgeMs) return no('commons_head_stale');
      for (const n of new Set([block.number,tip.number])) {
        const refused=await verifies(n,digest,signature);
        if (refused) return no(refused);
      }
      lap('commons_signature');

      const local=await readFinalizedHead(issuer);
      lap('town_head');
      if (!local || local.finalized!==true || local.authenticated!==true || local.pending!==false ||
          local.head.issuer!==issuer || !time(local.observedAtMs) ||
          !time(local.freshUntilMs) || local.freshUntilMs-local.observedAtMs>maxAgeMs) return no('town_head_unavailable');
      if (local.head.sequence!==sequence) return no('town_head_moved');
      const [anchored,again,id]=await Promise.all([
        chain.getBlock({blockNumber:block.number}),chain.getBlock({blockTag:'latest'}),chain.getChainId(),
      ]);
      lap('commons_exit');
      const end=now();
      const freshUntilMs=Math.min(recorded+maxAgeMs,body.freshUntilMs,local.freshUntilMs);
      if (id!==observer.chainId) return no('commons_wrong_chain');
      if (anchored.hash!==block.hash || anchored.number!==block.number ||
          again.hash!==tip.hash || again.number!==tip.number) return no('commons_head_moved');
      if (!time(end) || end<started || local.observedAtMs>end) return no('witness_verifier_failed');
      if (end>=freshUntilMs) return no('witness_aged_out');
      return {...binding,observerRef:'sha256:'+credentialDigestOf({...body,signature}).slice(2),
        authenticated:true,independent:true,finalized:true,pending:false,observedAtMs:body.observedAtMs,freshUntilMs};
    } catch { return no('witness_verifier_failed'); }
  };
}
