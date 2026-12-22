// Spec 462 §6. The publisher must present one operator-approved delegation
// from this issuer. The vault checks its own ledger before each operation.
import { delegationOfWire, verifyDelegationWire, type DelegationWireLike } from '@agenticprimitives/a2a';
import {
  ROOT_AUTHORITY, VAULT_RECORD_SCOPE_ENFORCER, buildVaultRecordScopeCaveat,
  decodeTimestampTerms, decodeVaultRecordScopeTerms, hashDelegation, vaultRecordScopeAllows,
} from '@agenticprimitives/delegation';
import { parseEip155Caip10, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { actReadsOf, isConfirmedEvidence, observedWireChecks, type AuthorityEnv } from '@ap-home/shared/authority-observations';
import type { Address, Hex } from 'viem';
import { enforcersFromEnv } from './org-wire.js';
import { vaultServerId } from './vault-server-id.js';

type GrantEnv = AuthorityEnv & { VAULT_SERVER_ID?: string; TIMESTAMP_ENFORCER?: string; VALUE_ENFORCER?: string };
interface Installation {
  env: GrantEnv;
  issuer: string;
  publisher: Address;
  wire: DelegationWireLike;
  grantDigest: Hex32;
  publicationKeyId: string;
}
type Request = {issuer:string; publisher:string; resource:string; action:'read'|'write'|'release'};
const address = (a:unknown):a is Address =>
  typeof a==='string' && /^0x[0-9a-f]{40}$/i.test(a) && !/^0x0{39}[01]$/i.test(a);
const bytes = (b:unknown,max:number):b is Hex =>
  typeof b==='string' && b.length<=2+2*max && /^0x(?:[a-f0-9]{2})+$/i.test(b);
const statusPrefix='vault:credential.status:';
const publicationPrefix='vault:credential.publication:';

function bind({env,issuer,publisher,wire,grantDigest,publicationKeyId}:Installation) {
  const owner = parseEip155Caip10(issuer);
  const manager = env.DELEGATION_MANAGER;
  if (!owner || !Number.isSafeInteger(owner.chainId) || owner.chainId<1 || env.CHAIN_ID!==String(owner.chainId) ||
      !address(owner.address) || issuer!=='eip155:'+env.CHAIN_ID+':'+owner.address.toLowerCase() ||
      !address(publisher) || publisher.toLowerCase()===owner.address.toLowerCase() ||
      !address(manager) || !address(env.UNIVERSAL_SIGNATURE_VALIDATOR) ||
      !address(env.TIMESTAMP_ENFORCER) || !address(env.VALUE_ENFORCER) ||
      typeof grantDigest!=='string' || !/^0x[0-9a-f]{64}$/.test(grantDigest) ||
      typeof publicationKeyId!=='string' || !/^issuer-publication:[A-Za-z0-9._:-]{1,190}$/.test(publicationKeyId)) return null;

  if (!wire || wire.delegator?.toLowerCase()!==owner.address.toLowerCase() ||
      wire.delegate?.toLowerCase()!==publisher.toLowerCase() || wire.authority!==ROOT_AUTHORITY ||
      !bytes(wire.signature,4096) || typeof wire.salt!=='string' || !/^\d{1,78}$/.test(wire.salt) ||
      BigInt(wire.salt)>=2n**256n || !Array.isArray(wire.caveats) || wire.caveats.length!==3) return null;
  const terms = new Map<string,Hex>();
  for (const c of wire.caveats) {
    if (!address(c.enforcer) || !bytes(c.terms,8192) || (c.args!==undefined && c.args!=='0x')) return null;
    terms.set(c.enforcer.toLowerCase(),c.terms);
  }
  const clock = terms.get(env.TIMESTAMP_ENFORCER.toLowerCase());
  const value = terms.get(env.VALUE_ENFORCER.toLowerCase());
  const scope = terms.get(VAULT_RECORD_SCOPE_ENFORCER.toLowerCase());
  if (terms.size!==3 || clock?.length!==130 || !value || !/^0x0{64}$/.test(value) || !scope) return null;
  const {validAfter,validUntil} = decodeTimestampTerms(clock);
  const active = ()=>{
    const time=BigInt(Date.now());
    return validAfter*1000n<=time && time<validUntil*1000n;
  };
  const server = vaultServerId(env);
  const journal = publicationPrefix+'journal:'+env.CHAIN_ID;
  const release = publicationPrefix+'release:'+publicationKeyId;
  const scopeGroups = decodeVaultRecordScopeTerms(scope);

  // Restrict every signed group, even ones unrelated to the immediate call.
  // Receipt prefixes cannot reach journal rows or other publication keys.
  function allows(resource:string,op:string,pattern:boolean) {
    if (resource===release) return op==='write';
    if (resource===journal || /^vault:credential\.publication:0x[0-9a-f]{64}$/.test(resource) ||
        (pattern && resource===publicationPrefix+'0x*')) return op==='read' || op==='write';
    return op==='read' && (resource===statusPrefix ||
      /^vault:credential\.(status|issued):0x[0-9a-f]{64}$/.test(resource) ||
      (pattern && (resource===statusPrefix+'*' || resource==='vault:credential.issued:*')));
  }
  if (!server || server.includes('*') || !scopeGroups.length ||
      scopeGroups.some(g=>g.server!==server || !g.resources.length || !g.ops.length ||
        g.resources.some(r=>g.ops.some(op=>!allows(r,op,true)))) ||
      buildVaultRecordScopeCaveat(scopeGroups).terms.toLowerCase()!==scope.toLowerCase()) return null;
  const digest = (d:ReturnType<typeof delegationOfWire>)=>hashDelegation(d,owner.chainId,manager);
  if (digest(delegationOfWire(wire))!==grantDigest) return null;
  const enforcers = enforcersFromEnv(env as Record<string,string|undefined>);
  return async (request:Request) => {
    const {resource,action} = request;
    const op = action==='release' ? 'write' : action;
    if (request.issuer!==issuer || request.publisher!==publisher.toLowerCase() || typeof resource!=='string' || (action==='release')!==(resource===release) ||
        !allows(resource,op,false) || !vaultRecordScopeAllows(scopeGroups,{server,resource,op}) || !active()) return false;
    let confirmed = true;
    const checks = observedWireChecks(actReadsOf(env),observation=>{
      if (!isConfirmedEvidence(observation) || observation.chainId!==owner.chainId ||
          observation.subject.toLowerCase()!==owner.address.toLowerCase() || observation.digest!==grantDigest)
        confirmed=false;
    });
    const ok = await verifyDelegationWire({
      wire,expectedDelegator:owner.address,expectedDelegate:publisher,enforcers,checks:{digest,...checks},
    });
    return ok && confirmed && active();
  };
}

export function createPublicationGrant(config:Installation):(request:Request)=>Promise<boolean> {
  let check:ReturnType<typeof bind>;
  try {
    check=bind({...config,env:{...config.env},wire:structuredClone(config.wire)});
  } catch { check=null; }
  return async request=>{
    try { return check ? await check(request) : false; }
    catch { return false; }
  };
}
