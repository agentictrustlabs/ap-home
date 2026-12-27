import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildCaveat, buildVaultRecordScopeCaveat, encodeTimestampTerms, encodeValueTerms,
  hashDelegation, ROOT_AUTHORITY, type Delegation, type VaultRecordScopeGrant,
} from '@agenticprimitives/delegation';
import { actReadsOf } from '@ap-home/shared/authority-observations';
import type { Address, Hex } from 'viem';
import { createPublicationGrant } from '../src/issuer-publication-grant.js';
import { observedActReads, TEST_DM, TEST_USV } from './helpers/observed-chain.js';

vi.mock('@ap-home/shared/authority-observations',async original=>({
  ...await original<typeof import('@ap-home/shared/authority-observations')>(),actReadsOf:vi.fn(),
}));
afterEach(()=>{vi.resetAllMocks();vi.useRealTimers();});

const address=(digit:string)=>('0x'+digit.repeat(40)) as Address;
const owner=address('a'),publisher=address('b'),issuer='eip155:34348:'+owner;
const env={CHAIN_ID:'34348',DELEGATION_MANAGER:TEST_DM,UNIVERSAL_SIGNATURE_VALIDATOR:TEST_USV,
  TIMESTAMP_ENFORCER:address('4'),VALUE_ENFORCER:address('5'),VAULT_SERVER_ID:'cedar-vault'};
const keyId='issuer-publication:cedar';
const receipt='vault:credential.publication:0x'+'3'.repeat(64);
const journal='vault:credential.publication:journal:34348';
const release='vault:credential.publication:release:'+keyId;
const status='vault:credential.status:0x'+'4'.repeat(64);
const issued='vault:credential.issued:0x'+'4'.repeat(64);
const now=()=>Math.floor(Date.now()/1000);
const group=(resources:string[],ops=['read']):VaultRecordScopeGrant=>({server:env.VAULT_SERVER_ID,resources,ops});
const inventory=group(['vault:credential.status:*','vault:credential.issued:*']);
const publication=group([journal,'vault:credential.publication:0x*'],['read','write']);
const authority=group([release],['write']);

function setup(groups=[inventory,publication,authority],change:(grant:Delegation)=>void=()=>{}) {
  const grant:Delegation={delegator:owner,delegate:publisher,salt:8n,signature:'0x1234',authority:ROOT_AUTHORITY,caveats:[
    buildVaultRecordScopeCaveat(groups),buildCaveat(env.TIMESTAMP_ENFORCER,encodeTimestampTerms(now()-60,now()+180)),
    buildCaveat(env.VALUE_ENFORCER,encodeValueTerms(0n)),
  ]};
  change(grant);
  const wire={...grant,salt:String(grant.salt)};
  const grantDigest=hashDelegation(grant,34348,TEST_DM);
  const options={env,issuer,publisher,wire,grantDigest,publicationKeyId:keyId};
  const state={revoked:false,valid:true,offline:false};
  const signature=vi.fn((who:Address,digest:Hex,sig:Hex)=>
    state.valid && who===owner && digest===grantDigest && sig===grant.signature);
  const revoked=vi.fn((digest:Hex)=>{
    if(state.offline) throw Error('RPC unavailable');
    return state.revoked || digest!==grantDigest;
  });
  vi.mocked(actReadsOf).mockImplementation(()=>observedActReads({isValidSig:signature,isRevoked:revoked},env));
  return {options,check:createPublicationGrant(options),state,signature,revoked};
}

describe('issuer publication delegation',()=>{
  it('checks the issuer, publisher, grant, signature and revocation on every authorized operation',async()=>{
    const {check,signature,revoked}=setup();
    const operations=[
      ['read','vault:credential.status:'],['read',status],['read',issued],['read',receipt],['write',receipt],
      ['read',journal],['write',journal],['release',release],
    ] as const;
    for(const [action,resource] of operations) expect(await check({publisher,issuer,resource,action})).toBe(true);
    expect(signature).toHaveBeenCalledTimes(operations.length);
    expect(revoked).toHaveBeenCalledTimes(operations.length);
  });

  it('keeps release separate from reads, writes, other keys, other chains and history mutation',async()=>{
    const {check}=setup();
    for(const [action,resource] of [
      ['write',release],['read',release],['release',receipt],['release',release+'-other'],['release',journal],
      ['read',journal+'1'],['read','vault:credential.publication:0x*'],['write',status],['write',issued],
      ['read','vault:credential.issued:'],['read','vault:credential.status:*'],['read',receipt+'1'],
      ['read','vault:credential.publication:journal:41'],['read','vault:org.profile'],
    ] as const) expect(await check({publisher,issuer,resource,action})).toBe(false);
    expect(await check({publisher:address('e'),issuer,resource:receipt,action:'read'})).toBe(false);
    expect(await check({publisher,issuer:'eip155:41:'+owner,resource:receipt,action:'read'})).toBe(false);
    expect(actReadsOf).not.toHaveBeenCalled();
    const scoped=setup([group([receipt]),group([release],['write'])]);
    expect(await scoped.check({publisher,issuer,resource:receipt,action:'read'})).toBe(true);
    expect(await scoped.check({publisher,issuer,resource:receipt,action:'write'})).toBe(false);
    expect(await scoped.check({publisher,issuer,resource:journal,action:'read'})).toBe(false);
  });

  it('rejects an otherwise approved digest containing any additional or excessive authority',async()=>{
    for(const broad of [
      group(['vault:credential.publication:*']),group(['vault:credential.*']),group(['vault:credential.status*']),
      group([release+'-different'],['write']),group([release],['read']),group([issued],['write']),
      group([receipt],['delete']),group(['vault:org.profile']),{...inventory,server:'another-estate'},
    ]) {
      const {check}=setup([authority,broad]);
      expect(await check({publisher,issuer,resource:release,action:'release'})).toBe(false);
    }
    expect(actReadsOf).not.toHaveBeenCalled();
  });

  it('fails closed on a different wire, signer, server, delegation manager, timestamp or value caveat',async()=>{
    const {options}=setup();
    const query={publisher,issuer,resource:release,action:'release' as const};
    for(const patch of [
      {publisher:address('e')},{publicationKeyId:'*'},{grantDigest:('0x'+'d'.repeat(64)) as Hex},
      {env:{...env,VAULT_SERVER_ID:'other'}},{env:{...env,DELEGATION_MANAGER:address('1')}},
      {env:{...env,CHAIN_ID:'41'}},{wire:{...options.wire,salt:'10'}},
    ]) expect(await createPublicationGrant({...options,...patch})(query)).toBe(false);
    for(const change of [
      (g:Delegation)=>{g.delegator=address('c');},
      (g:Delegation)=>{g.delegate=address('e');},
      (g:Delegation)=>{g.authority=('0x'+'c'.repeat(64)) as Hex;},
      (g:Delegation)=>{g.caveats[2]=buildCaveat(env.VALUE_ENFORCER,encodeValueTerms(1n));},
      (g:Delegation)=>{g.caveats[1]=buildCaveat(env.TIMESTAMP_ENFORCER,encodeTimestampTerms(0,now()));},
      (g:Delegation)=>{g.caveats[1]=buildCaveat(env.TIMESTAMP_ENFORCER,encodeTimestampTerms(now()+30,now()+60));},
      (g:Delegation)=>{g.caveats[2]=g.caveats[1]!;},
      (g:Delegation)=>{g.caveats.splice(1,1);},
      (g:Delegation)=>{g.caveats[0]!.args='0x01';},
      (g:Delegation)=>{g.caveats[0]!.terms='0x1234';},
    ]) expect(await setup(undefined,change).check(query)).toBe(false);
    expect(actReadsOf).not.toHaveBeenCalled();
  });

  it('pins the grant and rejects a signature that finishes verification after expiry',async()=>{
    vi.useFakeTimers({toFake:['Date']});
    const {check,options}=setup();
    const query={publisher,issuer,action:'release' as const,resource:release};
    options.wire.caveats[0]!.terms='0x00';
    expect(await check(query)).toBe(true);
    expect(await createPublicationGrant(options)(query)).toBe(false);
    vi.mocked(actReadsOf).mockReturnValueOnce(observedActReads({isValidSig:()=>{
      vi.setSystemTime(Date.now()+180_000);
      return true;
    }},env));
    expect(await check(query)).toBe(false);
  });

  it('never caches a pass across revocation, signature failure, an unreadable chain, expiry or a foreign chain',async()=>{
    vi.useFakeTimers({toFake:['Date']});
    const {state,check,options}=setup();
    const query={publisher,issuer,resource:release,action:'release' as const};
    expect(await check(query)).toBe(true);
    state.revoked=true;
    expect(await check(query)).toBe(false);
    state.revoked=false;state.valid=false;
    expect(await check(query)).toBe(false);
    state.valid=true;state.offline=true;
    expect(await check(query)).toBe(false);
    state.offline=false;
    expect(await check(query)).toBe(true);
    vi.mocked(actReadsOf).mockReturnValueOnce(observedActReads({isValidSig:()=>true},{...env,CHAIN_ID:'41'}));
    expect(await check(query)).toBe(false);
    vi.mocked(actReadsOf).mockReturnValueOnce(observedActReads({isValidSig:()=>true,block:()=>0n},env));
    expect(await check(query)).toBe(false);
    const read=createPublicationGrant(options);
    vi.setSystemTime(Date.now()+180_000);
    expect(await read(query)).toBe(false);
  });
});
