// Public inputs to the estate's installation. Never accept a URL, signer, or
// credential inventory from an HTTP caller.
import { createPublicKey } from 'node:crypto';
import { credentialDigestOf as digest } from '@agenticprimitives/verifiable-credentials';
import { createStatusFinalityReader, statusCommitmentCall, type ProfileReader } from '../../apps/vault/src/issuer-publication-journal.ts';
import { ESTATE_ISSUER_SUITES, estateIssuerKeyId, parseEstateIssuer, STATUS_PURPOSES, statusListUrl } from '../../apps/shared/src/estate-issuer.ts';
import { issuerAgentOf } from '../estate-oneclick/issuer.mts';
import type { EstateDeclaration } from '../estate-shape.mts';
import type { PublicationCore } from '../../apps/agent-runtime/src/issuer-publication-custody.ts';
import type { PublicationService, StatusRevisionInput } from '../../apps/agent-runtime/src/issuer-status-set.ts';

type Head = Parameters<typeof statusCommitmentCall>[1];
type Key = { kty:'EC'; crv:'P-256'; x:string; y:string };
export type Installation = {
  type:'ap.estate-publication.v1';
  estate:string;
  vpcServiceId:string;
  resolver:Hex;
  predicate:Hex;
  revision:{keyId:string;akcsKeyId:string;publicKeyJwk:Key};
  head:Head;
};
type Hex = `0x${string}`;
export type Snapshot = Awaited<ReturnType<PublicationService['publish']>>;
export type InstallationPlan = ReturnType<typeof publicationPlan>;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const exact = (v:object,keys:string) => !!v && Object.keys(v).sort().join(' ')===keys;
function check(ok:unknown, reason:string):asserts ok {
  if (!ok) throw Error(reason);
}

function point(key:Key) {
  check(exact(key,'crv kty x y') && key.kty==='EC' && key.crv==='P-256' &&
    [key.x,key.y].every(x=>typeof x==='string' && /^[\w-]{43}$/.test(x) && Buffer.from(x,'base64url').toString('base64url')===x),
  'invalid_publication_key');
  createPublicKey({key,format:'jwk'});
  return key.x+'.'+key.y;
}

export function publicationPlan(estate:EstateDeclaration, vars:Record<string,string>, input:Installation) {
  const id=estate.id, origin='https://'+estate.homeHost;
  check(exact(input,'estate head predicate resolver revision type vpcServiceId') &&
    input.type==='ap.estate-publication.v1' && /^[a-z][a-z0-9-]{1,30}$/.test(id) &&
    input.estate===id && vars.ESTATE_ID===id && origin===new URL(origin).origin && vars.BROKER_ISS===origin &&
    uuid.test(input.vpcServiceId) && vars.PROFILE_RESOLVER?.toLowerCase()===input.resolver,'wrong_estate_publication');
  const declared=parseEstateIssuer(JSON.stringify(estate.issuer));
  check(declared && exact(declared,'agent attestationRegistry chainId facets statusMode type') && vars.ISSUER && digest(JSON.parse(vars.ISSUER))===digest(declared) &&
    String(declared.chainId)===vars.CHAIN_ID && issuerAgentOf(estate).agent===declared.agent.toLowerCase() &&
    vars.INTERACTIONS_SERVICE_SA?.toLowerCase()===declared.agent.toLowerCase(),'issuer_not_installed');
  check(!vars.AKCS_ISSUER_TOKEN && !vars.ISSUER_STATUS_REVISION && !vars.ISSUER_STATUS_VAULT,'conflicting_publication_bindings');
  const issuer={...declared,statusMode:'vault' as const};
  const {head,revision}=input;
  check(exact(head,'count inventoryDigest issuer sequence type') && exact(revision,'akcsKeyId keyId publicKeyJwk') &&
    revision.keyId==='issuer-publication:'+id+'-connect-1' && uuid.test(revision.akcsKeyId),'invalid_publication_manifest');
  const profile={issuer:issuer.agent,chainId:issuer.chainId,resolver:input.resolver,predicate:input.predicate};
  const {to,data,commitment}=statusCommitmentCall(profile,head);
  const routes=Object.create(null) as Record<'revocation'|'suspension'|'token',string>;
  check(issuer.facets.length===2,'missing_issuer_facets');
  const points=[point(revision.publicKeyJwk)], keys=[revision.akcsKeyId];
  for (const suite of ESTATE_ISSUER_SUITES) {
    const f=issuer.facets.find(f=>f.suite===suite);
    check(f && exact(f,'akcsKeyId attestation document suite') && exact(f.document,'facet facetHash signature') &&
      exact(f.document.facet,'credentialTypes keyId publicKeyJwk subjectAgent suite type validFrom') &&
      uuid.test(f.akcsKeyId) && f.document.facet.keyId===estateIssuerKeyId(id,suite),'wrong_issuer_facet');
    points.push(point(f.document.facet.publicKeyJwk as Key));
    keys.push(f.akcsKeyId);
    for (const purpose of STATUS_PURPOSES[suite]) routes[purpose]=statusListUrl(origin,f.document.facet.keyId,purpose);
  }
  check(new Set(keys).size===3 && new Set(points).size===3,'revision_key_reused');
  const service=id+'-issuer-publication';
  // Stable across inventory changes. Approval for the unsigned operation below
  // separately binds a single head. The operator never receives an RPC to set it.
  const pins={type:input.type,estate:id,origin,profile,issuer,revision,service,vpcServiceId:input.vpcServiceId};
  const installation=digest(pins);
  if (estate.issuerPublication || vars.ISSUER_PUBLICATION_PINS) {
    const approved={service,installation,revision};
    check(declared.statusMode==='vault' && estate.issuerPublication && vars.ISSUER_PUBLICATION_PINS &&
      digest(estate.issuerPublication)===digest(approved) &&
      digest(JSON.parse(vars.ISSUER_PUBLICATION_PINS))===digest(approved),'existing_publication_pin_changed');
  }
  const call={chainId:issuer.chainId,from:issuer.agent,to,data,value:'0',commitment};
  return {pins,installation,call,approval:digest({installation,call}),head,routes};
}

export async function checkCommitment(plan:InstallationPlan,client:ProfileReader,now=Date.now) {
  const observed=await createStatusFinalityReader(plan.pins.profile,client,now)();
  check(observed.commitment===plan.call.commitment,'status_commitment_mismatch');
  return observed;
}

export async function checkPublication(plan:InstallationPlan,snapshot:Snapshot,verify:PublicationCore['verifyStatusRevision'],now=Date.now) {
  const {lists,revision,validFrom,validUntil}=snapshot;
  const {issuer,sequence}=plan.head;
  const {keyId,publicKeyJwk}=plan.pins.revision;
  check(exact(snapshot,'lists revision validFrom validUntil') && lists && Object.keys(lists).length===3 &&
    Number.isSafeInteger(validFrom) && Number.isSafeInteger(validUntil) && validFrom<=now() && now()<validUntil,'stale_publication');
  const named={} as StatusRevisionInput['lists'];
  for (const [purpose,url] of Object.entries(plan.routes)) {
    const body=lists[url];
    check(typeof body==='string' && body.length>0 && body.length<=1048576,'missing_publication_list');
    named[purpose as keyof typeof named]={url,body};
  }
  check(await verify(revision,{issuer,sequence,keyId,publicKeyJwk,url:plan.pins.origin+'/status/revision',
    issuedAt:validFrom/1000,expiresAt:validUntil/1000,lists:named,nowSeconds:Math.floor(now()/1000)})===true &&
    now()<validUntil,'invalid_publication_revision');
}
