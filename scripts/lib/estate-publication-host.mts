// Managed operator host only. Install each estate separately on its own private
// VPC service. Private callers may request a current projection, never a mutation.
import { issueStatusRevision,verifyStatusRevision,restoreCredentialStatusSlots } from '@agenticprimitives/verifiable-credentials';
import { createHash,timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { createCustodiedPublication, type CustodiedPublication } from '../../apps/agent-runtime/src/issuer-publication-custody.ts';
import type { PublicationInstallation } from '../../apps/vault/src/issuer-publication.ts';
import { checkPublication, type InstallationPlan } from './estate-publication.mts';

type Service = ReturnType<typeof createCustodiedPublication>;
type Authority = Omit<CustodiedPublication,'core'|'keyId'|'publicationKeyId'|'publicKeyJwk'|'publisher'> & {
  createAkcsEs256Signer:CustodiedPublication['core']['createAkcsEs256Signer'];
  liveness:CustodiedPublication['publisher']['liveness'];
};

// Use on the vault side only. Supply the remaining operator-owned ports to
// installIssuerPublication. The managed host receives the scoped source and
// authorizeRelease ports, never the write journal or the vault's credentials.
export function vaultPublicationPins(plan:InstallationPlan) {
  const {profile,issuer,revision}=plan.pins;
  return {profile,expectedLists:issuer.facets.map(f=>f.document.facet.keyId),
    publicationKeyId:revision.keyId,restoreSlots:restoreCredentialStatusSlots} satisfies Pick<PublicationInstallation,'profile'|'expectedLists'|'publicationKeyId'|'restoreSlots'>;
}

export function estatePublicationHost(plan:InstallationPlan,authority:Authority,callerSha256:string) {
  const {revision,issuer,origin}=plan.pins;
  const {liveness,createAkcsEs256Signer,...dependencies}=authority;
  const service=createCustodiedPublication({...dependencies,
    core:{createAkcsEs256Signer,issueStatusRevision,verifyStatusRevision},publisher:{issuer,homeOrigin:origin,liveness,now:Date.now},
    publicKeyJwk:revision.publicKeyJwk,publicationKeyId:revision.keyId,keyId:revision.akcsKeyId});
  return {service,server:publicationListener(plan.installation,service,callerSha256)};
}

// Capture precisely the signed, public data consumed by the builder. An
// inventory or authority change at either boundary prevents activation.
export async function publicationSnapshot(plan:InstallationPlan,service:Service,now=Date.now) {
  const requireHead=async()=>{
    const current=await service.current();
    if(!current || current.issuer!==plan.head.issuer || current.sequence!==plan.head.sequence ||
        current.count!==plan.head.count || current.inventoryDigest!==plan.head.inventoryDigest ||
        !Number.isSafeInteger(current.freshUntilMs) || current.freshUntilMs<=now()) throw Error('publication_head_changed');
    return current.freshUntilMs;
  };
  const until=await requireHead();
  const {lists,revision,validFrom,validUntil}=await service.publish();
  const snapshot={lists,revision,validFrom,validUntil};
  await checkPublication(plan,snapshot,verifyStatusRevision,now);
  await requireHead();
  if(until<=now()) throw Error('publication_expired');
  return snapshot;
}

export function publicationListener(installation:string,service:Service,callerSha256:string) {
  if (!/^0x[0-9a-f]{64}$/.test(installation) || !/^[0-9a-f]{64}$/.test(callerSha256)) throw Error('invalid_publication_host');
  const expected=Buffer.from(callerSha256,'hex');
  return createServer({requestTimeout:10000,headersTimeout:5000},async(req,res)=>{
    res.setHeader('content-type','application/json');
    res.setHeader('cache-control','private, no-store');
    try {
      const value=req.headers['x-ap-authorization'];
      const caller=typeof value==='string' && /^Bearer ([\w-]{43,128})$/.exec(value)?.[1];
      if (req.method!=='POST'||req.url!=='/v1/estate-publication'||req.headers['content-type']!=='application/json'||
        !caller||!timingSafeEqual(expected,createHash('sha256').update(caller).digest())) throw Error();
      let size=0;
      const parts:Buffer[]=[];
      for await (const chunk of req) {
        if ((size+=chunk.length)>4*1024*1024) throw Error();
        parts.push(chunk);
      }
      const body=JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (body?.installation!==installation) throw Error();
      const keys=Object.keys(body).sort().join(' ');
      let valueOut;
      if (keys==='installation op' && body.op==='current') valueOut=await service.current();
      else if (keys==='installation op' && body.op==='publish') valueOut=await service.publish();
      else if (keys==='input installation op token' && body.op==='verifyRevision' && typeof body.token==='string')
        valueOut=await service.verifyRevision(body.token,body.input)===true;
      else throw Error();
      res.end(JSON.stringify(valueOut));
    } catch { res.writeHead(403).end('null'); }
  });
}
