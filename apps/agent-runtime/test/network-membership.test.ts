import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateBrokerKeypair, mintIdToken, publishJwks } from '@agenticprimitives/connect';
import {
  buildCaveat, buildVaultRecordScopeCaveat, encodeAllowedTargetsTerms, encodeTimestampTerms, encodeValueTerms,
  hashDelegation, ROOT_AUTHORITY, type Delegation,
} from '@agenticprimitives/delegation';
import type { Address, Hex } from 'viem';
import { actReadsOf } from '@ap-home/shared/authority-observations';
import { observedActReads, TEST_DM, TEST_USV } from './helpers/observed-chain.js';
import { verifyRelyingIdToken } from '../src/custody-oidc.js';
import { interactionsGrantScopes } from '@agenticprimitives/fabric/interactions';
import { InteractionsDO, REQUIRED_SCOPES } from '../src/interactions-do.js';
import { withRealAudit } from './helpers/audit-store.js';
import { networkMembership, verifyNetworkMembership, NETWORK_MEMBER_OP, recordedNetworkWitness } from '../src/network-membership.js';
import { handleNetwork, type NetworkPorts } from '../src/personal-network.js';

vi.mock('../src/custody-oidc.js',()=>({verifyRelyingIdToken:vi.fn()}));
vi.mock('@ap-home/shared/authority-observations',async original=>({
  ...await original<typeof import('@ap-home/shared/authority-observations')>(), actReadsOf:vi.fn(),
}));
const address = (digit:string) => ('0x'+digit.repeat(40)) as Address;
const person=address('1'), other=address('2');
const governor='0x146295f679bc52b92ce26bfdcca23bbca8de68a8';
const workspace='0x5e2c7f46e93e5f7fc4fbce977b6fa16fc8be400d';
const env={ESTATE_ID:'faithnet',CHAIN_ID:'34348',BROKER_ISS:'https://www.faithnet.me',
  BROKER_JWKS_URL:'https://www.faithnet.me/test', DELEGATION_MANAGER:TEST_DM,UNIVERSAL_SIGNATURE_VALIDATOR:TEST_USV,
  TIMESTAMP_ENFORCER:address('3'),VALUE_ENFORCER:address('4'),ALLOWED_TARGETS_ENFORCER:address('5'),
  AGENT_RELATIONSHIP:address('6'),AGENT_NAME_REGISTRY:address('7')};
const token='synthetic-ephemeral-token';
const seconds=()=>Math.floor(Date.now()/1000);
const scope = (resources=['vault:org.profile'],server='demo-mcp') => buildVaultRecordScopeCaveat([{server,resources,ops:['read']}]);
function grant(issuer:Address=governor,access=scope(),start=0,end=seconds()+3600):Delegation {
  return {delegator:issuer, delegate:person, salt:8n, authority:ROOT_AUTHORITY, signature:'0x1234',
    caveats:[access, buildCaveat(env.TIMESTAMP_ENFORCER,encodeTimestampTerms(start,end)),buildCaveat(env.VALUE_ENFORCER,encodeValueTerms(0n))]};
}
const wire = (d:Delegation) => ({...d,salt:String(d.salt)});
const row = (d=grant()) => ({orgAgent:d.delegator,relationship:'member',memberAccessDelegation:wire(d)});
const roster=(...orgs:unknown[])=>{
  const response=vi.fn(async()=>Response.json({orgs}));
  vi.stubGlobal('fetch',response);
  return response;
};
function chain(d:Delegation,verdict:'ok'|'bad'|'revoked'|'offline'='ok'){
  const expected=hashDelegation(d,34348,TEST_DM);
  vi.mocked(actReadsOf).mockReturnValue(observedActReads({
    isValidSig:(signer,digest,sig)=>verdict!=='bad' && signer===d.delegator && digest===expected && sig===d.signature,
    isRevoked:(digest:Hex)=>{if(verdict==='offline')throw Error();return verdict==='revoked'||digest!==expected;},
  },env));
}
beforeEach(()=>{
  vi.mocked(verifyRelyingIdToken).mockResolvedValue({ok:true,sa:person,caip:person,clientId:'saltexchange'});
});
afterEach(()=>{vi.unstubAllGlobals();vi.resetAllMocks();vi.useRealTimers();});

describe('Salt Exchange owner-scoped grant witness',()=>{
  it('keeps only the minimal grant fields and checks live signature and revocation again without a token',async()=>{
    const d=grant();chain(d);
    const request=roster({...row(d),memberAccessDelegation:{...wire(d),notes:'never-copy'},orgName:'other private data'});
    const proof=await networkMembership(env,person,token);
    expect(proof).toMatchObject({app:'saltexchange',owner:person,issuer:governor,kind:'member'});
    expect(request).toHaveBeenCalledWith('https://www.faithnet.me/connect/related-orgs',expect.objectContaining({
      headers:{authorization:'Bearer '+token},redirect:'manual',
    }));
    expect(JSON.stringify(proof)).not.toMatch(/synthetic-ephemeral-token|never-copy|other private data/);
    expect(await verifyNetworkMembership(env,person,proof!)).toBe(true);
    for(const state of ['bad','revoked','offline'] as const){
      chain(d,state);
      expect(await verifyNetworkMembership(env,person,proof!)).toBe(false);
    }
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('recognizes a workspace membership and the independently checked oversight shape',async()=>{
    const access=scope(['vault:directory.data','vault:conversation.index','vault:content.catalog','vault:content.artifact.*']);
    const d=grant(workspace,access);chain(d);roster(row(d));
    expect(await networkMembership(env,person,token)).toMatchObject({issuer:workspace,kind:'member'});
    const steward=grant(governor,buildCaveat(env.ALLOWED_TARGETS_ENFORCER,
      encodeAllowedTargetsTerms([env.AGENT_RELATIONSHIP,env.AGENT_NAME_REGISTRY])));
    chain(steward);
    roster({orgAgent:governor,relationship:'steward',stewardshipDelegation:wire(steward)});
    expect(await networkMembership(env,person,token)).toMatchObject({issuer:governor,kind:'steward'});
    roster({orgAgent:governor,relationship:'member',stewardshipDelegation:wire(steward)});
    expect(await networkMembership(env,person,token)).toBeNull();
  });
  it('does not send the token across estates, to another app, for another owner or on a redirect',async()=>{
    const request=roster(row());
    expect(await networkMembership({...env,CHAIN_ID:'34349'},person,token)).toBeNull();
    expect(await networkMembership({...env,ESTATE_ID:'elsewhere'},person,token)).toBeNull();
    expect(await networkMembership(env,other,token)).toBeNull();
    vi.mocked(verifyRelyingIdToken).mockResolvedValueOnce({ok:true,sa:person,caip:person,clientId:'other-app'});
    expect(await networkMembership(env,person,token)).toBeNull();
    vi.mocked(verifyRelyingIdToken).mockResolvedValueOnce({ok:true,sa:person,caip:'eip155:1:'+person,clientId:'saltexchange'});
    expect(await networkMembership(env,person,token)).toBeNull();
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(Response.redirect('https://invalid.example'));
    expect(await networkMembership(env,person,token)).toBeNull();
  });
  it('denies self-assertions, wrong authority, unapproved scopes, duplicate or expired caveats and partial chain reads',async()=>{
    for(const d of [
      grant(other), {...grant(),delegate:other}, {...grant(),delegator:person,delegate:governor},
      grant(governor,scope(['vault:message.body:*'])),grant(governor,scope(undefined,'another-vault')),
      grant(governor,scope(),seconds()+60),grant(governor,scope(),0,seconds()-1),
      {...grant(),caveats:[scope(),scope(),scope()]},
    ]){
      chain(d);roster(row(d));
      expect(await networkMembership(env,person,token)).toBeNull();
    }
    const d=grant();chain(d);
    roster({...row(d),status:'suspended'});
    expect(await networkMembership(env,person,token)).toBeNull();
    roster({orgAgent:governor,membershipDelegation:wire({...d,delegator:person,delegate:governor})});
    expect(await networkMembership(env,person,token)).toBeNull();
    for(const state of ['bad','revoked'] as const){
      chain(d,state);roster(row(d));
      expect(await networkMembership(env,person,token)).toBeNull();
    }
  });
  it('distinguishes unavailable authority from a verified refusal',async()=>{
    const d=grant(); chain(d,'offline');
    const request=roster(row(d));
    await expect(networkMembership(env,person,token)).rejects.toThrow('verification unavailable');
    request.mockResolvedValueOnce(new Response(null,{status:503}));
    await expect(networkMembership(env,person,token)).rejects.toThrow('verification unavailable');
    request.mockResolvedValueOnce(new Response(null,{status:403}));
    expect(await networkMembership(env,person,token)).toBeNull();
  });
  it('rechecks witness owner, deployment, digest, scoped evidence, time window and bounded lifetime',async()=>{
    vi.useFakeTimers({toFake:['Date']});
    const d=grant(governor,scope(),0,seconds()+365*86400);chain(d);roster(row(d));
    const proof=(await networkMembership(env,person,token))!;
    expect(proof.expiresAt-proof.checkedAt).toBe(30*86400000);
    expect(await verifyNetworkMembership(env,other,proof)).toBe(false);
    expect(await verifyNetworkMembership({...env,CHAIN_ID:'31337'},person,proof)).toBe(false);
    expect(await verifyNetworkMembership(env,person,{...proof,salt:'9'})).toBe(false);
    expect(await verifyNetworkMembership(env,person,{...proof,expiresAt:proof.expiresAt+1})).toBe(false);
    expect(await verifyNetworkMembership(env,person,{...proof,kind:'steward'})).toBe(false);
    vi.setSystemTime(proof.expiresAt);
    expect(await verifyNetworkMembership(env,person,proof)).toBe(false);
  });
  it('reaches owner approval with a signed relying token and verified named account, never from a role alone',async()=>{
    const broker = await generateBrokerKeypair('ES256');
    const jwks = await publishJwks([broker as never]);
    const auth = await vi.importActual<typeof import('../src/custody-oidc.js')>('../src/custody-oidc.js');
    vi.mocked(verifyRelyingIdToken).mockImplementation(auth.verifyRelyingIdToken);
    const jwt = await mintIdToken({
      sub:('eip155:34348:' + person) as Parameters<typeof mintIdToken>[0]['sub'],
      iss:env.BROKER_ISS, aud:'saltexchange', nonce:'sign-in-nonce', ttlSeconds:600,
    }, broker);
    const d=grant(); chain(d);
    let admitted = true;
    vi.stubGlobal('fetch',async (url:string,init?:RequestInit)=>{
      if (url === env.BROKER_JWKS_URL) return Response.json(jwks);
      if (url === env.BROKER_ISS + '/connect/session-status') return Response.json({ active: true });
      if (url === env.BROKER_ISS+'/connect/related-orgs' && new Headers(init?.headers).get('authorization')==='Bearer '+jwt)
        return Response.json({orgs:admitted?[row(d)]:[{orgAgent:governor,relationship:'member',role:'vetter'}]});
      throw Error('Unexpected test request');
    });
    const present = vi.fn(async()=>({enabled:false}));
    const ports:NetworkPorts={
      async caller() {
        const who=await auth.verifyRelyingIdToken(jwt,env);
        return who.ok ? {ok:true,sa:who.sa,app:who.clientId} : who;
      },
      naming:{reverseResolve:async()=> 'community-member.me',resolveName:async()=>person},
      check:async()=>false,vault:()=>{throw Error('Access before approval');},
      personal:{op:present,membership:(id,bearer)=>networkMembership(env,id,bearer),
        verify:(id,proof)=>verifyNetworkMembership(env,id,proof)},
    };
    const call=()=>handleNetwork(new Request('https://a2a.faithnet.io/network',{
      method:'POST',headers:{authorization:'Bearer '+jwt,'content-type':'application/json',origin:'https://saltexchange.faithnet.town'},
      body:JSON.stringify({owner:person,action:'view'}),
    }),env,ports);
    expect((await call()).status).toBe(428);
    expect(present).toHaveBeenCalledWith(person,expect.objectContaining({kind:'present',witness:expect.objectContaining({owner:person})}));
    expect(JSON.stringify(present.mock.calls)).not.toContain(jwt);
    admitted=false;
    expect((await call()).status).toBe(403);
    admitted=true;
    ports.naming.resolveName=async()=>other;
    expect((await call()).status).toBe(403);
    expect(present).toHaveBeenCalledTimes(1);
  });
});

describe('An invitation and signed acceptance in the Salt governor vault',()=>{
  function fixture(){
    const admission=grant();
    const accepted={...grant(person,scope(['vault:member.profile:'+governor]),0,seconds()+1200),delegate:governor,signature:'0x4321' as Hex};
    const membership={type:'ap.org.membership.v1',organizationAgent:governor,memberAgent:person,
      roleAssignment:{assignedRole:'vetter',materializedByDelegation:wire(accepted)}};
    const invite={status:'pending',delegation:wire(admission)};
    const denied=new Set<string>();
    vi.mocked(actReadsOf).mockReturnValue(observedActReads({
      isValidSig:(signer,digest,signature)=>[admission,accepted].some(d=>d.delegator===signer &&
        digest===hashDelegation(d,34348,TEST_DM) && d.signature===signature),
      isRevoked:digest=>denied.has(digest),
    },env));
    return {admission,accepted,membership,invite,denied};
  }
  it('reads only an authenticated owner record and its issuer grant, validates both again on every peer request',async()=>{
    const {membership,invite,admission,accepted,denied}=fixture();
    const records=new Map<string,unknown>([
      ['org.membership:member:'+person,membership],
      ['org.invite:agent:'+person,invite],
    ]);
    const marker='synthetic-worker-internal';
    const g=wire(grant(governor,scope([...REQUIRED_SCOPES])));
    const delivery=wire(grant(governor,scope(['vault:org.invite:*'])));
    const state={storage:{async put(){},async get(key:string){return key==='state'?{grant:g,deliveryGrant:delivery}:undefined;}}};
    const reads:string[]=[];
    const obj=new InteractionsDO(state as unknown as DurableObjectState,
      withRealAudit({...env,A2A_INTERNAL_MARKER:marker}) as unknown as ConstructorParameters<typeof InteractionsDO>[1],{
        async erc1271(){return false;},async isRevoked(){return true;},
        async vaultTool(_grant,name,args){
          if(name!=='get_vault_record') throw Error('Unexpected tool');
          const key=(args as {recordType:string}).recordType;
          reads.push(key);
          expect(_grant).toEqual(key.startsWith('org.invite:') ? delivery : g);
          return Response.json({ok:true,data:records.get(key) ?? null});
        },
      });
    const path='https://do/interactions/'+governor+'/'+NETWORK_MEMBER_OP;
    const direct=await obj.fetch(new Request(path,{method:'POST',body:JSON.stringify({member:person})}));
    expect(direct.status).toBe(403);expect(reads).toEqual([]);
    const interactions={idFromName:(id:string)=>id,get(id:string){
      expect(id).toBe(governor);
      return {fetch:(request:Request)=>{expect(request.url).toBe(path);return obj.fetch(request);}};
    }};
    const local={...env,A2A_INTERNAL_MARKER:marker,INTERACTIONS:interactions as unknown as DurableObjectNamespace};
    const home=roster({orgAgent:governor,membershipDelegation:wire(accepted),relationship:'member'});
    const proof=await networkMembership(local,person,token);
    expect(proof).toMatchObject({app:'saltexchange',kind:'record',owner:person,issuer:governor});
    expect(proof?.expiresAt).toBe(Number(BigInt('0x'+accepted.caveats[1]!.terms.slice(-64)))*1000);
    expect(JSON.stringify(proof)).not.toMatch(/signature|vetter|caveats|synthetic/);
    expect(reads).toEqual([...records.keys()]);
    expect(await verifyNetworkMembership(local,person,proof!)).toBe(true);
    for(const d of [admission,accepted]){
      denied.add(hashDelegation(d,34348,TEST_DM));
      expect(await verifyNetworkMembership(local,person,proof!)).toBe(false);
      denied.clear();
    }
    expect(await verifyNetworkMembership(local,person,{...proof!,digest:'0xab'})).toBe(false);
    expect(await verifyNetworkMembership({...local,INTERACTIONS:undefined},person,proof!)).toBe(false);
    records.set('org.membership:member:'+person,{...membership,endedAt:new Date().toISOString()});
    expect(await verifyNetworkMembership(local,person,proof!)).toBe(false);
    expect(home).toHaveBeenCalledTimes(1);
  });
  it('uses Fabric’s read-only invitation scope without a delivery grant, including a Home-scoped join absent from related-orgs',async()=>{
    const {membership,invite}=fixture();
    const marker='synthetic-internal';
    const current=wire(grant(governor,buildVaultRecordScopeCaveat(interactionsGrantScopes('demo-mcp',[]))));
    const legacy=wire(grant(governor,scope([...REQUIRED_SCOPES])));
    const grants:{grant:typeof current;deliveryGrant?:typeof current}={grant:current};
    const state={storage:{async put(){},async get(key:string){return key==='state'?grants:undefined;}}};
    const reads:unknown[]=[];
    let failRead='';
    const obj=new InteractionsDO(state as unknown as DurableObjectState,
      withRealAudit({...env,A2A_INTERNAL_MARKER:marker}) as unknown as ConstructorParameters<typeof InteractionsDO>[1],{
        async erc1271(){return false;},async isRevoked(){return true;},
        async vaultTool(signed,name,args){
          expect(name).toBe('get_vault_record');
          const key=String(args.recordType);
          reads.push(signed);
          if(key==='org.membership:member:'+person)return Response.json({ok:true,data:membership});
          expect(key).toBe('org.invite:agent:'+person);
          if(failRead)throw Error(failRead);
          return Response.json({ok:true,data:invite});
        },
      });
    const interactions={idFromName:(id:string)=>id,get:()=>({fetch:(req:Request)=>obj.fetch(req)})};
    const local={...env,A2A_INTERNAL_MARKER:marker,INTERACTIONS:interactions as unknown as DurableObjectNamespace};
    roster();
    const proof=await networkMembership(local,person,token);
    expect(proof).toMatchObject({issuer:governor,kind:'record'});
    expect(reads).toEqual([current,current]);
    grants.deliveryGrant=wire(grant(governor,scope(['vault:org.invite:*'])));
    reads.length=0;
    failRead='session_leaf_required — synthetic detail';
    await expect(networkMembership(local,person,token)).rejects.toMatchObject({reason:'grantRequired'});
    expect(reads).toEqual([current,current]); // Vault refusals never trigger a second read with broader rights.
    failRead='synthetic private vault detail';
    await expect(networkMembership(local,person,token)).rejects.toMatchObject({
      reason:'governorReadUnavailable',message:expect.not.stringContaining('synthetic'),
    });
    expect(await verifyNetworkMembership(local,person,proof!)).toBe(false);
    failRead='';
    grants.grant=legacy;
    for(const missing of [
      undefined, wire(grant(governor,scope(['vault:org.invite:*'],'wrong-server'))),
      wire(grant(workspace,scope(['vault:org.invite:*']))),
      wire(grant(governor,buildVaultRecordScopeCaveat([{server:'demo-mcp',resources:['vault:org.invite:*'],ops:['write']}]))),
    ]){
      grants.deliveryGrant=missing;
      reads.length=0;
      await expect(networkMembership(local,person,token)).rejects.toMatchObject({reason:'grantRequired'});
      expect(reads).toEqual([legacy]);
    }
    grants.grant=current;
    chain(grant(),'offline');
    await expect(networkMembership(local,person,token)).rejects.toMatchObject({reason:'authorityUnavailable'});
  });
  it('classifies internal route failures without leaking response bodies, RPC errors or bearer data',async()=>{
    roster();
    for(const fetch of [
      async()=>{throw Error('private vault fault');},
      async()=>new Response('private vault fault',{status:503}),
      async()=>Response.json({ok:true,witness:{owner:other}}),
    ]){
      const interactions={idFromName:(id:string)=>id,get:()=>({fetch})};
      const local={...env,A2A_INTERNAL_MARKER:'synthetic-marker',INTERACTIONS:interactions as unknown as DurableObjectNamespace};
      await expect(networkMembership(local,person,token)).rejects.toMatchObject({
        name:'GovernorWitnessUnavailable',reason:'governorReadUnavailable',message:expect.not.stringMatching(/private|synthetic/),
      });
    }
  });
  it('rejects a role alone, ended membership, withdrawn invitation, wrong issuer or incorrect scope',async()=>{
    const {membership,invite,accepted}=fixture();
    const readInvite=vi.fn(async()=>invite);
    for(const record of [null,{}, {role:'vetter'},{...membership,endedAt:'2026-12-10'},
      {...membership,organizationAgent:workspace},{...membership,memberAgent:other}]){
      expect(await recordedNetworkWitness(env,governor,person,async()=>record,readInvite)).toBeNull();
    }
    expect(await recordedNetworkWitness(env,workspace,person,async()=>membership,readInvite)).toBeNull();
    expect(readInvite).not.toHaveBeenCalled();
    for(const record of [null,{...invite,status:'removed'},{...invite,status:'declined'},
      {...invite,delegation:wire(grant(workspace))},{...invite,delegation:wire(grant(governor,scope(['vault:message.body:*'])))}]){
      expect(await recordedNetworkWitness(env,governor,person,async()=>membership,async()=>record)).toBeNull();
    }
    for(const d of [grant(person,scope(['vault:member.profile:'+workspace])),
      grant(person,scope(['vault:member.profile:'+governor]),0,seconds()-1)]){
      const bad={...membership,roleAssignment:{materializedByDelegation:wire({...accepted,caveats:d.caveats})}};
      expect(await recordedNetworkWitness(env,governor,person,async()=>bad,readInvite)).toBeNull();
    }
  });
});
