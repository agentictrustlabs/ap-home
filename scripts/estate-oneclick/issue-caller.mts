// Operator-only post-build step. Renew the estate Connect caller without touching
// custody, publishing callers, owner packages or the normal runtime grant.
import { createAkcsEs256Signer, loadSecret, staticTokenProvider } from '@agenticprimitives/key-custody';
import { parseEstateIssuer, estateIssuerKeyId, estateIssuerKeyName } from '../../apps/shared/src/estate-issuer.ts';
import { estateVcFacetCredentialTypes } from '../../apps/shared/src/estate-credential-types.ts';
import { ID_RE, RESERVED_IDS } from './declaration.mts';
import { commands, operatorCmd, type CvmRun } from './kms.mts';
import type { TownProfile } from './town.mts';
import { accreditation } from './accredit.mts';

type Kms = TownProfile['kms'];
const suite = 'es256-vc-jose';
const signing = 'ES256_ISSUE_SHA256';
const operations = ['key-public-key','key-sign'];
export const ISSUE_SECRET = 'AKCS_CREDENTIAL_ISSUE_TOKEN';
export const LEASE_SECONDS = 3600;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const address = /^0x(?!0{40}$)[a-f0-9]{40}$/;
const hash = /^0x(?!0{64}$)[a-f0-9]{64}$/;
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error('Estate issuance refused. ' + reason);
}

// Only operator-owned public pins. The signed town receipt is checked on every run.
export interface IssueTarget {
  estate: string; requestId: string; tenantLabel: string;
  town: string; chainId: number; epoch: string; registry: string; agent: string;
  issuer: string; keyId: string; kmsOrigin: string; accountId: string; runtimeEtag: string;
}
export function issuePlan(p: IssueTarget) {
  check(p && typeof p === 'object' && Object.keys(p).sort().join(' ') ===
    'accountId agent chainId epoch estate issuer keyId kmsOrigin registry requestId runtimeEtag tenantLabel town' &&
    Object.entries(p).every(([k,v]) => k === 'chainId' ? Number.isSafeInteger(v) && v > 0 : typeof v === 'string') &&
    ID_RE.test(p.estate) && !RESERVED_IDS.has(p.estate) && ID_RE.test(p.town) && p.estate !== p.town &&
    /^req_[A-Za-z0-9]{6,40}$/.test(p.requestId) && /^estate-[a-f0-9]{32}$/.test(p.tenantLabel) &&
    /^ep_[0-9a-f]{16}$/.test(p.epoch) && uuid.test(p.keyId) && hash.test(p.runtimeEtag) &&
    [p.registry,p.agent,p.issuer].every(a => address.test(a)) && new Set([p.registry,p.agent,p.issuer]).size === 3 &&
    /^[a-f0-9]{32}$/.test(p.accountId) && /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}$/.test(p.kmsOrigin) &&
    new URL(p.kmsOrigin).origin === p.kmsOrigin, 'Check the operator target.');
  return { caller:p.estate+'-issue', purpose:estateIssuerKeyId(p.estate,suite), signing,
    runtime:p.estate+'-runtime', secret:ISSUE_SECRET, leaseSeconds:LEASE_SECONDS };
}

export function issueCommands(k: Kms, p: IssueTarget) {
  const { caller, purpose } = issuePlan(p);
  const op = operatorCmd(k);
  const key = estateIssuerKeyName(p.estate,suite);
  const command = (s: string) => 'set -a; . '+k.envFile+' 2>/dev/null; set +a\n'+op+' '+s;
  // Keep the VM response bounded. Reject a disabled, duplicate or broader
  // subject rather than silently creating a replacement binding. An older
  // operator that cannot attest signing purposes cannot pass this check.
  const select = `import sys,json
t,=[x for x in json.load(sys.stdin)["tenants"] if x["tenantId"]=="${p.estate}"]
cs=t["callers"]
ks=[x for x in t["keys"] if x["name"]=="${key}" or x["purpose"]=="${purpose}" or x["keyId"]=="${p.keyId}"]
others=[c for c in cs if c["status"]=="ACTIVE" and c["subject"]!="${caller}" and ("key-sign" in c["operations"] or "*" in c["operations"]) and ("*" in c["purposes"] or "${purpose}" in c["purposes"])]
print("ISSUE "+json.dumps(dict(label=t["name"],active=t["status"]=="ACTIVE",keys=ks,callers=[c for c in cs if c["subject"]=="${caller}"],exclusive=all(c.get("signingPurposes") and "*" not in c["signingPurposes"] and "${signing}" not in c["signingPurposes"] for c in others))))`;
  return {
    status: command("status 2>/dev/null | python3 -c '"+select+"'"),
    bind: command(`bind-caller --tenant-id ${p.estate} --issuer ${k.issuer} --subject ${caller} --name "${p.estate} issue" --operations ${operations.join(',')} --purposes ${purpose} --audiences ${purpose} --protection-levels CVM_WRAPPED --signing-purposes ${signing} --require-authority-evidence >/dev/null 2>&1`),
    mint: commands({...k,tokenTtlSecs:LEASE_SECONDS},p.estate).mint(caller),
  };
}

function bound(run: CvmRun, k: Kms, p: IssueTarget) {
  const { status } = issueCommands(k,p);
  const row = /^ISSUE (\{.*\})\s*$/m.exec(run(status,{secret:true}))?.[1];
  check(row,'The key service did not report an exact grant.');
  const data = JSON.parse(row);
  const {purpose,caller} = issuePlan(p);
  const key = data.keys?.[0];
  check(data.active === true && data.label === p.tenantLabel && data.exclusive === true &&
    data.keys?.length === 1 && key?.name === estateIssuerKeyName(p.estate,suite) &&
    key.keyId === p.keyId && key.purpose === purpose && key.kind === 'SIGNING' &&
    key.state === 'ACTIVE' && key.protectionLevel === 'CVM_WRAPPED',
    'Check tenant ownership, key state and competing grants.');
  if (Array.isArray(data.callers) && !data.callers.length) return false;
  const c = data.callers?.[0];
  check(data.callers?.length === 1 && c?.status === 'ACTIVE' && c.issuer === k.issuer &&
    c.subject === caller && uuid.test(c.callerId) && c.signingPurposes?.length === 1 &&
    c.signingPurposes[0] === signing && c.purposes?.length === 1 && c.purposes[0] === purpose &&
    Array.isArray(c.operations) && c.operations.length === operations.length && operations.every(s => c.operations.includes(s)),
    'Check the dedicated caller. No existing grant was changed.');
  return true;
}

type Binding = {name:string; type:string; text?:string};
export function issueRuntime(p: IssueTarget, etag: string, bindings: Binding[], installed = false) {
  const {purpose} = issuePlan(p);
  const byName = new Map(bindings.map(b => [b.name,b]));
  const plain = (name:string) => byName.get(name)?.type === 'plain_text' ? byName.get(name)?.text : undefined;
  check(etag === p.runtimeEtag && byName.size === bindings.length &&
    plain('ESTATE_ID') === p.estate && plain('CHAIN_ID') === String(p.chainId) &&
    plain('AKCS_TENANT_ID') === p.estate && plain('AKCS_BASE_URL') === p.kmsOrigin &&
    plain('A2A_KMS_BACKEND') === 'agentic-kms' && plain('INTERACTIONS_SERVICE_SA')?.toLowerCase() === p.issuer &&
    byName.get('CREDENTIAL_EVIDENCE')?.type === 'secret_text' &&
    !byName.has('ISSUANCE_EVIDENCE_ES256_KEY') && !byName.has('PRESENTATION_EVIDENCE_ES256_KEY') &&
    ((!installed && !byName.has(ISSUE_SECRET)) || byName.get(ISSUE_SECRET)?.type === 'secret_text'),
    'Check the deployed runtime, tenant and external evidence service.');
  const issuer = parseEstateIssuer(plain('ISSUER'));
  const entries = issuer?.facets.filter(f=>f.suite===suite || f.akcsKeyId===p.keyId);
  const entry = entries?.[0];
  const facet = entry?.document.facet;
  check(issuer?.agent.toLowerCase() === p.issuer && issuer.statusMode === 'vault' &&
    issuer.chainId === p.chainId && issuer.attestationRegistry.toLowerCase() === p.registry &&
    entries?.length === 1 && entry?.suite === suite && entry.akcsKeyId === p.keyId &&
    hash.test(entry.attestation.toLowerCase()) && facet?.keyId === purpose &&
    // The published facet signs every type of the estate's table: one anchored facet covers them all.
    Array.isArray(facet.credentialTypes) && estateVcFacetCredentialTypes(plain('BROKER_ISS')).every(type => facet.credentialTypes.includes(type)) &&
    facet.publicKeyJwk?.kty === 'EC' && facet.publicKeyJwk.crv === 'P-256' &&
    !('d' in facet.publicKeyJwk), 'Check the published Connect membership facet and vault status.');
  const {x,y} = facet.publicKeyJwk;
  check([x,y].every(v => typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v)), 'Invalid facet public key.');
  return {x,y};
}

type Ports = {
  run:CvmRun;
  lease:(command:string)=>string;
  runtime:(installed:boolean)=>Promise<{x:unknown;y:unknown}>;
  install:(token:string)=>Promise<void>;
  pins:string; send?:typeof fetch; now?:()=>number;
};

export async function renewIssueCaller(p:IssueTarget,k:Kms,ports:Ports) {
  const plan=issuePlan(p);
  const now=ports.now ?? (()=>Math.floor(Date.now()/1000));
  const approve=async()=>{
    const outcome=await accreditation({...p,part:'all'},{pins:ports.pins,send:ports.send,now});
    check(outcome.state==='done','Town membership accreditation is unavailable.');
  };
  const command=issueCommands(k,p);
  await ports.runtime(false);
  await approve();
  if(!bound(ports.run,k,p)){
    ports.run(command.bind,{secret:true});
    check(bound(ports.run,k,p),'Caller could not be confirmed after binding.');
  }
  const token=ports.lease(command.mint);
  check(/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token),'Missing issue lease.');
  // AKCS authenticates the bearer on the public read. Check its target and
  // expiry locally too, before sending it to either the service or the Worker.
  const decode=(part:string)=>JSON.parse(Buffer.from(part,'base64url').toString('utf8'));
  const [header,claims]=token.split('.').map((v,i)=>i<2 ? decode(v):null);
  check(header.alg==='EdDSA' && header.kid===k.kid && claims.iss===k.issuer &&
    claims.aud===k.audience && claims.sub===plan.caller &&
    Number.isSafeInteger(claims.iat) && claims.iat<=now()+5 && claims.iat>now()-120 &&
    claims.exp===claims.iat+LEASE_SECONDS && uuid.test(claims.jti),'Wrong issuing lease or lifetime.');
  const signer=await createAkcsEs256Signer({
    baseUrl:p.kmsOrigin,tenantId:p.estate,acceptedProtectionLevels:['CVM_WRAPPED'],
    tokenProvider:staticTokenProvider(loadSecret<'akcs-token'>(token)),maxRetries:0,
    ...(ports.send ? {fetch:ports.send}:{}),
  },{keyId:p.keyId,signingPurpose:signing});
  const jwk=signer.publicJwk();
  const deployed=await ports.runtime(false);
  check(deployed.x===jwk.x && deployed.y===jwk.y,'The deployed issuer key differs from the custody service.');
  await approve();
  check(now()<claims.exp-1800,'Lease renewal timed out.');
  await ports.install(token);
  await ports.runtime(true);
  return {...plan,expiresAt:claims.exp};
}
