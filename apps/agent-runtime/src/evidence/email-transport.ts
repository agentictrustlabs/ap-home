import { privateCredentialJson } from '../private-credential-service.js';
import { publicationStations } from '../issuer-publication-stations.js';

export interface Bridge {
  BROKER_CALLER:string;
  BROKER_VPC?:{fetch(request:Request):Promise<Response>};
  BROKER_ORIGIN?:string;
  BROKER_ACCESS_ID?:string;
  BROKER_ACCESS_SECRET?:string;
  /** Absent, the email station's broker. `names` selects the naming station's
   * own process (ap-federation spec 464). The operator sets it, never a caller. */
  BROKER_STATION?:string;
}

export async function callBroker(env:Bridge,role:'holder'|'issuer'|'vault',input:object,send=fetch) {
  if (!['holder','issuer','vault'].includes(role)||!/^[\w-]{43,256}$/.test(env.BROKER_CALLER)) throw Error('authority_offline');
  const headers = new Headers({'content-type':'application/json','cache-control':'no-store',
    'x-ap-authorization':'Bearer '+env.BROKER_CALLER});
  if (env.BROKER_STATION!==undefined && env.BROKER_STATION!=='names') throw Error('authority_offline');
  const names=env.BROKER_STATION==='names';
  let origin='http://127.0.0.1:'+publicationStations[names ? 'names' : 'email'].authorityPort;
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
  const request=new Request(origin+(names ? '/v1/name-authority/' : '/v1/email-authority/')+role,{
    method:'POST',redirect:'manual',credentials:'omit',signal:AbortSignal.timeout(8000),
    headers,body:JSON.stringify(input),
  });
  // A failed or absent VPC binding can never fall through to public fetch.
  const res=env.BROKER_VPC ? await env.BROKER_VPC.fetch(request) : await send(request);
  if(res.status!==200 || res.redirected)throw Error('authority_offline');
  return await privateCredentialJson(res,32_768) as Record<string,unknown>;
}
