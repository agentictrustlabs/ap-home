// Private deployment only. The runtime has no VPC caller or signing capability.
import { WorkerEntrypoint } from 'cloudflare:workers';
import type { PublicationService, StatusRevisionInput, VerifiedStatusHead } from './issuer-status-set.js';

interface Env {
  INSTALLATION:string;
  PUBLICATION_VPC:Fetcher;
  PUBLICATION_CALLER:string;
}
type Command = { op:'current'|'publish' } | { op:'verifyRevision'; token:string; input:StatusRevisionInput };

async function call<T>(env:Env, command:Command):Promise<T> {
  if (!/^0x[0-9a-f]{64}$/.test(env.INSTALLATION) || !/^[\w-]{43,128}$/.test(env.PUBLICATION_CALLER))
    throw Error('publication_not_bound');
  const response=await env.PUBLICATION_VPC.fetch(new Request('http://127.0.0.1:8793/v1/estate-publication',{
    method:'POST', redirect:'manual', credentials:'omit', signal:AbortSignal.timeout(30000),
    headers:{'content-type':'application/json','cache-control':'no-store',
      'x-ap-authorization':'Bearer '+env.PUBLICATION_CALLER},
    body:JSON.stringify({installation:env.INSTALLATION,...command}),
  }));
  if (response.status!==200 || response.redirected || response.headers.get('content-type')!=='application/json')
    throw Error('publication_unavailable');
  return response.json<T>();
}

export default class EstatePublication extends WorkerEntrypoint<Env> implements PublicationService {
  override async fetch() { return new Response(null,{status:404}); }

  async current(...args:never[]) {
    if (args.length) throw Error('publication_takes_no_input');
    try {
      const h=await call<VerifiedStatusHead|null>(this.env,{op:'current'});
      if (!h) return null;
      const {issuer,sequence,count,inventoryDigest,freshUntilMs}=h;
      return {issuer,sequence,count,inventoryDigest,freshUntilMs};
    } catch { return null; }
  }

  async publish(...args:never[]) {
    if (args.length) throw Error('publication_takes_no_input');
    const {lists,revision,validFrom,validUntil}=await call<Awaited<ReturnType<PublicationService['publish']>>>(
      this.env,{op:'publish'});
    return {lists,revision,validFrom,validUntil};
  }

  async verifyRevision(token:string,input:StatusRevisionInput) {
    try { return await call(this.env,{op:'verifyRevision',token,input})===true; }
    catch { return false; }
  }
}
