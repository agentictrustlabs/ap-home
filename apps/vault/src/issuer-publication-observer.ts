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
}

function witness(input:unknown,binding:Binding,at:number) {
  const record = input as PublicationObservation & {signature:Hex};
  if (!record || Object.getPrototypeOf(record)!==Object.prototype ||
      Reflect.ownKeys(record).length!==8 ||
      !['type','issuer','observerId','sequence','receiptDigest','observedAtMs','freshUntilMs','signature']
        .every(k=>Object.getOwnPropertyDescriptor(record,k)?.value!==undefined)) return null;
  const {type,issuer,observerId,sequence,receiptDigest,observedAtMs,freshUntilMs,signature}=record;
  if (type!=='IssuerPublicationObservationV1' || issuer!==binding.issuer || observerId!==binding.observerId ||
      sequence!==binding.sequence || receiptDigest!==binding.receiptDigest ||
      !time(observedAtMs) || !time(freshUntilMs) || observedAtMs>at || freshUntilMs<=at ||
      freshUntilMs-observedAtMs>maxAgeMs || typeof signature!=='string' ||
      signature.length>8194 || !/^0x(?:[a-f0-9]{2})+$/i.test(signature)) return null;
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
  async function verifies(blockNumber:bigint,digest:Hex32,signature:Hex) {
    const code=await chain.getCode({address,blockNumber});
    if (typeof code!=='string' || !/^0x(?:[0-9a-f]{2})+$/i.test(code) || classifyAccountCode(code)!=='contract') return false;
    const magic=await chain.readContract({address,abi:erc1271,functionName:'isValidSignature',args:[digest,signature],blockNumber});
    return typeof magic==='string' && magic.toLowerCase()===ERC1271_MAGIC_VALUE;
  }

  return async request=>{
    try {
      const {sequence,receiptDigest}=request;
      if (request.issuer!==issuer || request.observerId!==observerId || !Number.isSafeInteger(sequence) ||
          sequence<1 || !hash(receiptDigest)) return null;
      const binding=Object.freeze({issuer,observerId,sequence,receiptDigest});
      const value=await readObservation(binding);
      const started=now();
      const proof=witness(value,binding,started);
      if (!time(started) || !proof || await chain.getChainId()!==observer.chainId) return null;
      const {body,signature}=proof;
      const digest=credentialDigestOf(body);
      const [block,tip]=await Promise.all([chain.getBlock({blockTag:'finalized'}),chain.getBlock({blockTag:'latest'})]);
      const recorded=Number(block.timestamp)*1000;
      const latest=Number(tip.timestamp)*1000;
      if (!hash(block.hash) || !hash(tip.hash) || typeof block.number!=='bigint' || typeof tip.number!=='bigint' ||
          block.number<1n || tip.number<block.number || (block.number===tip.number && block.hash!==tip.hash) ||
          !time(recorded) || !time(latest) || recorded>latest || latest>started || started>=recorded+maxAgeMs) return null;
      for (const n of new Set([block.number,tip.number])) if (!await verifies(n,digest,signature)) return null;

      const local=await readFinalizedHead(issuer);
      if (!local || local.finalized!==true || local.authenticated!==true || local.pending!==false ||
          local.head.issuer!==issuer || local.head.sequence!==sequence || !time(local.observedAtMs) ||
          !time(local.freshUntilMs) || local.freshUntilMs-local.observedAtMs>maxAgeMs) return null;
      const [anchored,again,id]=await Promise.all([
        chain.getBlock({blockNumber:block.number}),chain.getBlock({blockTag:'latest'}),chain.getChainId(),
      ]);
      const end=now();
      const freshUntilMs=Math.min(recorded+maxAgeMs,body.freshUntilMs,local.freshUntilMs);
      if (id!==observer.chainId || anchored.hash!==block.hash || anchored.number!==block.number ||
          again.hash!==tip.hash || again.number!==tip.number || !time(end) || end<started ||
          local.observedAtMs>end || end>=freshUntilMs) return null;
      return {...binding,observerRef:'sha256:'+credentialDigestOf({...body,signature}).slice(2),
        authenticated:true,independent:true,finalized:true,pending:false,observedAtMs:body.observedAtMs,freshUntilMs};
    } catch { return null; }
  };
}
