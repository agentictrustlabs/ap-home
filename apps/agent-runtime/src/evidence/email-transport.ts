import { privateCredentialJson } from '../private-credential-service.js';

export interface Bridge {
  BROKER_CALLER:string;
  BROKER_VPC?:{fetch(request:Request):Promise<Response>};
  BROKER_ORIGIN?:string;
  BROKER_ACCESS_ID?:string;
  BROKER_ACCESS_SECRET?:string;
}

export async function callBroker(env:Bridge,role:'holder'|'issuer'|'vault',input:object,send=fetch) {
  if (!['holder','issuer','vault'].includes(role)||!/^[\w-]{43,256}$/.test(env.BROKER_CALLER)) throw Error('authority_offline');
  const headers = new Headers({'content-type':'application/json','cache-control':'no-store',
    'x-ap-authorization':'Bearer '+env.BROKER_CALLER});
  let origin='http://127.0.0.1:8792';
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
  const request=new Request(origin+'/v1/email-authority/'+role,{
    method:'POST',redirect:'manual',credentials:'omit',signal:AbortSignal.timeout(8000),
    headers,body:JSON.stringify(input),
  });
  // A failed or absent VPC binding can never fall through to public fetch.
  const res=env.BROKER_VPC ? await env.BROKER_VPC.fetch(request) : await send(request);
  if(res.status!==200 || res.redirected)throw Error('authority_offline');
  return await privateCredentialJson(res,32_768) as Record<string,unknown>;
}
