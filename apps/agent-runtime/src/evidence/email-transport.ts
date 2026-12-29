import { privateCredentialJson } from '../private-credential-service.js';
import { ESTATE_SIGNER_ORIGIN, ESTATE_SIGNER_PATHS, estateAuthorityPort, publicationStations } from '../issuer-publication-stations.js';

export interface Bridge {
  BROKER_CALLER:string;
  BROKER_VPC?:{fetch(request:Request):Promise<Response>};
  BROKER_ORIGIN?:string;
  BROKER_ACCESS_ID?:string;
  BROKER_ACCESS_SECRET?:string;
  /** Absent, the email station's broker. `names` selects the naming station's
   * own process (ap-federation spec 464); `estate` the estate station's (Ring 0
   * spec 465 §6.2.3). The operator sets it, never a caller. */
  BROKER_STATION?:string;
  /** An isolated second naming authority on this tunnel. Only the pinned
   * private service binding can select it, never a request field. */
  NAME_BROKER_PORT?:string;
  /** The estate's signer Worker (evidence/estate-signer-worker.ts), a private service binding. Bound only with
   * `BROKER_STATION = "estate-direct"`, and then nothing else here is: no VPC service, no address, no access token. */
  ESTATE_SIGNER?:{fetch(request:Request):Promise<Response>};
}

/** `issue` is the estate authority Worker's one role, at the estate station's process only (estate-server.ts). */
export async function callBroker(env:Bridge,role:'holder'|'issuer'|'vault'|'issue',input:object,send=fetch) {
  if (!['holder','issuer','vault','issue'].includes(role)||!/^[\w-]{43,256}$/.test(env.BROKER_CALLER)) throw Error('authority_offline');
  const headers = new Headers({'content-type':'application/json','cache-control':'no-store',
    'x-ap-authorization':'Bearer '+env.BROKER_CALLER});
  if (env.BROKER_STATION!==undefined && !['names','estate','estate-direct'].includes(env.BROKER_STATION)) throw Error('authority_offline');
  const direct=env.BROKER_STATION==='estate-direct';
  const names=env.BROKER_STATION==='names', estate=env.BROKER_STATION==='estate'||direct;
  // An estate is on the station's process or on its signer Worker, by this Worker's own setting. The other path's
  // binding being present is an installation error: it is refused, never chosen.
  if (direct!==!!env.ESTATE_SIGNER || (direct && (env.BROKER_VPC || env.BROKER_ORIGIN || env.BROKER_ACCESS_ID || env.BROKER_ACCESS_SECRET))) throw Error('authority_offline');
  // Each station has its own roles. The estate station is reached over the private network binding only: never an
  // address, never an access token.
  if ((role==='issue')!==estate || (estate && !direct && !env.BROKER_VPC)) throw Error('authority_offline');
  let origin='http://127.0.0.1:'+(estate ? estateAuthorityPort : publicationStations[names ? 'names' : 'email'].authorityPort);
  if (env.NAME_BROKER_PORT !== undefined) {
    if (!names || !env.BROKER_VPC || env.NAME_BROKER_PORT !== '8806') throw Error('authority_offline');
    origin='http://127.0.0.1:8806';
  }
  if (direct) origin=ESTATE_SIGNER_ORIGIN;
  else if (env.BROKER_VPC) {
    if (env.BROKER_ORIGIN || env.BROKER_ACCESS_ID || env.BROKER_ACCESS_SECRET) throw Error('authority_offline');
  } else {
    const address=env.BROKER_ORIGIN;
    if (!address || new URL(address).origin!==address || !address.startsWith('https://') ||
      !env.BROKER_ACCESS_ID || !env.BROKER_ACCESS_SECRET) throw Error('authority_offline');
    origin=address;
    headers.set('cf-access-client-id',env.BROKER_ACCESS_ID);
    headers.set('cf-access-client-secret',env.BROKER_ACCESS_SECRET);
  }
  const request=new Request(direct ? origin+ESTATE_SIGNER_PATHS.issue : origin+(estate ? '/v1/estate-authority/' : names ? '/v1/name-authority/' : '/v1/email-authority/')+role,{
    method:'POST',redirect:'manual',credentials:'omit',signal:AbortSignal.timeout(8000),
    headers,body:JSON.stringify(input),
  });
  // A failed or absent VPC binding can never fall through to public fetch.
  const res=direct ? await env.ESTATE_SIGNER!.fetch(request) : env.BROKER_VPC ? await env.BROKER_VPC.fetch(request) : await send(request);
  if(res.status!==200 || res.redirected)throw Error('authority_offline');
  return await privateCredentialJson(res,32_768) as Record<string,unknown>;
}
