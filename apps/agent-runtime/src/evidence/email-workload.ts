// Operator process only. Each role maps to one AKCS caller. The pilot retains
// its original Ed25519 verifier. An ES256 workload issuer requires an isolated
// verifier with a different issuer and key from both evidence authorities.
import { z } from 'zod';
import { createManagedEs256 } from './managed-es256.js';

export const origin = z.url({protocol:/^https$/}).refine(s=>new URL(s).origin===s);
export const word = z.string().regex(/^[A-Za-z0-9._:-]{1,160}$/);
export const time = z.number().int().positive().safe();
export const point = z.strictObject({kty:z.literal('EC'),crv:z.literal('P-256'),
  x:z.string().regex(/^[\w-]{43}$/), y:z.string().regex(/^[\w-]{43}$/)});
export const managedKey = z.strictObject({keyUrl:z.string(),clientId:z.string(),publicKeyJwk:point});
export const signingAuthority = z.strictObject({issuer:origin,audience:word,managed:managedKey});
export type Authority = z.infer<typeof signingAuthority>;
export const workloadConfig = z.discriminatedUnion('mode',[
  z.strictObject({mode:z.literal('pilot'),issuer:z.literal('https://ap1-email-workloads.faithnet.internal'),
    audience:z.literal('ap1-email-workloads'), kid:z.literal('akcs-pilot-1'), publicKeyJwk:z.strictObject({
      kty:z.literal('OKP'),crv:z.literal('Ed25519'),x:z.string().regex(/^[\w-]{43}$/)})}),
  signingAuthority.extend({mode:z.literal('isolated')}).refine(p=>
    !['https://akcs-pilot.faithnet.internal','https://ap1-email-workloads.faithnet.internal'].includes(p.issuer) &&
    !['akcs-pilot','ap1-email-workloads'].includes(p.audience)),
]);

export function pinWorkloadOrigin(baseUrl:string,workload:z.infer<typeof workloadConfig>) {
  requireBroker(baseUrl!=='https://kms.faithnet.io' &&
    ((workload.mode==='pilot')===(baseUrl==='https://email-kms.agenticprimitives.net')));
}
export const roles = ['holder','vc','receipt','bitstring','token','publication','data'] as const;
export type Role = typeof roles[number];
export const defaultTenant = (role:Role) => role==='holder' ? 'ap1-email-holder-v1' : role==='data' ? 'commons-email-vault-v1' : 'commons-email-v1';
export const caller = (role:Role) => defaultTenant(role)+'-'+role;
/** The naming station's callers (ap-federation spec 464). It signs no receipt. */
export const nameTenant = (role:Role) => role==='holder' ? 'ap1-name-holder-v1' : role==='data' ? 'commons-names-vault-v1' : 'commons-names-v1';
export const nameCaller = (role:Role) => nameTenant(role)+'-'+role;
/** The estate station's callers (Ring 0 spec 465 §6.2.3): one tenant per estate on the isolated listener, holding
 * that estate's issuer keys. The estate is the operator's installation setting, never a caller's. A caller function
 * made here is the only kind the estate exchange mints for. */
const estateCallers=new WeakSet<(role:Role)=>string>();
export const estateTenant = (estate:string) => {
  requireBroker(typeof estate==='string' && /^[a-z][a-z0-9-]{1,30}$/.test(estate));
  return (_role:Role) => estate+'-issuer-v1';
};
export const estateCaller = (estate:string) => {
  const tenant=estateTenant(estate);
  const callerOf=(role:Role)=>tenant(role)+'-'+role;
  estateCallers.add(callerOf);
  return callerOf;
};
/** The estate station's PUBLICATION callers (estate-publication-server.ts). They are minted only by the estate
 * exchange's publication path, with its own bearer: the authority's path mints `vc` and nothing else. The issuer
 * tenant's roles here are the three status roles. */
const publicationCallers=new WeakSet<(role:Role)=>string>();
export const publicationRoles = ['bitstring','token','publication'] as const;
export const estatePublicationCaller = (estate:string) => {
  const tenant=estateTenant(estate);
  const callerOf=(role:Role)=>tenant(role)+'-'+role;
  publicationCallers.add(callerOf);
  return callerOf;
};
/** A second tenant the publication half asks for (the accreditors' status lists). The tenant and its role names are
 * the operator's configuration on the station's host, never a caller's. The subject is `<tenant>-<role>`. */
export const estateSecondCaller = (tenant:string) => {
  requireBroker(typeof tenant==='string' && /^[a-z][a-z0-9-]{1,62}$/.test(tenant));
  const callerOf=(role:Role)=>tenant+'-'+role;
  publicationCallers.add(callerOf);
  return callerOf;
};
export type Workload = (role:Role)=>Promise<{expiresAt:number;token:string}>;
export type Exchange = (request:{role:Role;subject:string;ttlSeconds:number})=>Promise<string>;
/** Clock difference accepted between this machine and the token's minter, in milliseconds. */
export const clockAllowance=2000;
export function requireBroker(condition:unknown):asserts condition {
  if (!condition) throw Error('email_authority_refused');
}
const encode=(value:object)=>Buffer.from(JSON.stringify(value)).toString('base64url');
export function managedAuthority(config:Authority, now:()=>number) {
  const {issuer:iss,audience:aud,managed} = signingAuthority.parse(config);
  const signer = createManagedEs256(managed);
  return {kid:signer.kid, async mint(sub:string,expiresAt:number,claims:Record<string,string>={}) {
    const iat=Math.floor(now()/1000), exp=Math.min(iat+30,Math.floor(expiresAt/1000));
    requireBroker(exp>iat && Number.isSafeInteger(exp) && sub.length>0);
    const header=encode({alg:'ES256',kid:signer.kid,typ:'JWT'});
    const input=header+'.'+encode({...claims,iss,aud,sub,iat,nbf:iat,exp,jti:crypto.randomUUID()});
    const signature=await signer.sign(new TextEncoder().encode(input));
    requireBroker(now()<exp*1000);
    return {token:input+'.'+Buffer.from(signature).toString('base64url'),expiresAt:exp*1000};
  }};
}

function payload(encoded:string) {
  const raw=Buffer.from(encoded,'base64url');
  requireBroker(raw.toString('base64url')===encoded);
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
}

/** `allowed`: the role names this workload mints for. Default: the stations' closed set. */
export function emailWorkload(config:z.infer<typeof workloadConfig>, exchange:Exchange|undefined, now=Date.now,
  callerOf:(role:Role)=>string=caller, allowed:readonly string[]=roles):Workload {
  const pinned=workloadConfig.parse(config);
  const managed=pinned.mode==='isolated' ? managedAuthority(pinned,now) : null;
  requireBroker(pinned.mode==='pilot' ? typeof exchange==='function' : !exchange);
  return async role=>{
    requireBroker(allowed.includes(role));
    const subject=callerOf(role);
    if (pinned.mode==='isolated') return managed!.mint(subject,now()+30_000);
    const before=now();
    const token=await exchange!({role,subject,ttlSeconds:30});
    requireBroker(typeof token==='string' && token.length<=8192 && /^[\w-]+\.[\w-]+\.[\w-]{86}$/.test(token));
    const [header,body,sig]=token.split('.');
    const h=payload(header!), p=payload(body!);
    requireBroker(h.alg==='EdDSA' && h.kid===pinned.kid && (!h.typ||h.typ==='JWT') &&
      Object.keys(h).every(k=>['alg','kid','typ'].includes(k)));
    const key=await crypto.subtle.importKey('jwk',pinned.publicKeyJwk,'Ed25519',false,['verify']);
    requireBroker(await crypto.subtle.verify('Ed25519',key,Uint8Array.from(Buffer.from(sig!,'base64url')),
      new TextEncoder().encode(header+'.'+body)));
    const expiresAt=time.parse(p.exp)*1000;
    // The token is minted on another machine. Its whole-second issue time can be a
    // little ahead of this clock, so allow the same two seconds on both sides.
    // The signature, issuer, audience, subject and 30 second life are checked as before.
    requireBroker(p.iss===pinned.issuer && p.aud===pinned.audience && p.sub===subject &&
      time.parse(p.iat)*1000>=before-2000 && p.iat*1000<=now()+clockAllowance && p.exp-p.iat<=30 &&
      (p.nbf===undefined||time.parse(p.nbf)*1000<=now()) && expiresAt>now());
    return {token,expiresAt};
  };
}

/** The service unit pins the infrastructure CA in NODE_EXTRA_CA_CERTS. */
/** Each station has its own token exchange: its own listener, bearer and callers. */
export const emailExchange='https://10.60.1.5:9447/v1/email-workload';
export const nameExchange='https://10.60.1.5:9449/v1/names-workload';
/** The estate exchange has two paths, each with its own bearer: this one mints only `vc`, for the authority (8791). */
export const estateExchange='https://10.60.1.5:9451/v1/estate-workload';
/** And this one mints the status roles and the accreditors' roles, for the publication process (8799). */
export const estatePublicationExchange='https://10.60.1.5:9451/v1/estate-publication-workload';
export function pilotExchange(bearer:string, send=fetch, callerOf:(role:Role)=>string=caller,
  endpoint:typeof emailExchange|typeof nameExchange|typeof estateExchange|typeof estatePublicationExchange=emailExchange,
  allowed:readonly string[]=roles):Exchange {
  requireBroker(/^[\w.-]{32,512}$/.test(bearer));
  // A station's callers are minted only by that station's exchange, and each estate path only for its own callers.
  requireBroker((endpoint===nameExchange)===(callerOf===nameCaller) && (endpoint===estateExchange)===estateCallers.has(callerOf) &&
    (endpoint===estatePublicationExchange)===publicationCallers.has(callerOf));
  return async body=>{
    requireBroker(allowed.includes(body.role) && body.subject===callerOf(body.role) && body.ttlSeconds===30);
    const response=await send(endpoint,{
      method:'POST',headers:{authorization:'Bearer '+bearer,'content-type':'application/json'},
      redirect:'error',credentials:'omit',signal:AbortSignal.timeout(4000),body:JSON.stringify(body),
    });
    requireBroker(response.status===200 && !response.redirected &&
      /^application\/json(?:;|$)/i.test(response.headers.get('content-type')??''));
    return z.strictObject({token:z.string().min(32).max(8192)}).parse(await response.json()).token;
  };
}
