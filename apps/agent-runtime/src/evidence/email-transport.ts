import { privateCredentialJson } from '../private-credential-service.js';
import { estateAuthorityPort, publicationStations } from '../issuer-publication-stations.js';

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
}

/** `issue` is the estate authority Worker's one role, at the estate station's process only (estate-server.ts). */
export async function callBroker(env:Bridge,role:'holder'|'issuer'|'vault'|'issue',input:object,send=fetch) {
  if (!['holder','issuer','vault','issue'].includes(role)||!/^[\w-]{43,256}$/.test(env.BROKER_CALLER)) throw Error('authority_offline');
  const headers = new Headers({'content-type':'application/json','cache-control':'no-store',
    'x-ap-authorization':'Bearer '+env.BROKER_CALLER});
  if (env.BROKER_STATION!==undefined && env.BROKER_STATION!=='names' && env.BROKER_STATION!=='estate') throw Error('authority_offline');
  const names=env.BROKER_STATION==='names', estate=env.BROKER_STATION==='estate';
  // Each station has its own roles. The estate station is reached over the private network binding only: never an
  // address, never an access token.
  if ((role==='issue')!==estate || (estate && !env.BROKER_VPC)) throw Error('authority_offline');
  let origin='http://127.0.0.1:'+(estate ? estateAuthorityPort : publicationStations[names ? 'names' : 'email'].authorityPort);
  if (env.BROKER_VPC) {
    if (env.BROKER_ORIGIN || env.BROKER_ACCESS_ID || env.BROKER_ACCESS_SECRET) throw Error('authority_offline');
  } else {
    const address=env.BROKER_ORIGIN;
    if (!address || new URL(address).origin!==address || !address.startsWith('https://') ||
      !env.BROKER_ACCESS_ID || !env.BROKER_ACCESS_SECRET) throw Error('authority_offline');
    origin=address;
    headers.set('cf-access-client-id',env.BROKER_ACCESS_ID);
    headers.set('cf-access-client-secret',env.BROKER_ACCESS_SECRET);
  }
  const request=new Request(origin+(estate ? '/v1/estate-authority/' : names ? '/v1/name-authority/' : '/v1/email-authority/')+role,{
    method:'POST',redirect:'manual',credentials:'omit',signal:AbortSignal.timeout(8000),
    headers,body:JSON.stringify(input),
  });
  // A failed or absent VPC binding can never fall through to public fetch.
  const res=env.BROKER_VPC ? await env.BROKER_VPC.fetch(request) : await send(request);
  if(res.status!==200 || res.redirected)throw Error('authority_offline');
  return await privateCredentialJson(res,32_768) as Record<string,unknown>;
}
