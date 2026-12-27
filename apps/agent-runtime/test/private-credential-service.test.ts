import { expect, it } from 'vitest';
import { privateCredentialService, privateCredentialJson } from '../src/private-credential-service';

it('processes only bounded JSON through the exact private door',async()=>{
  let calls = 0;
  const binding = privateCredentialService('holder',async (path,body) => {
    calls++;
    if (body.fail) throw Error('private context');
    return { path };
  });
  const post = (url:string,body:string,headers:Record<string,string>={}) => binding.fetch(new Request(url,{
    method:'POST',headers:{'content-type':'application/json',...headers},body,redirect:'manual',
  }));
  const url='https://holder.internal/open';
  const ok=await post(url,'{}');
  expect(await privateCredentialJson(ok)).toEqual({path:'/open'});
  expect(ok.headers.get('cache-control')).toEqual('no-store');
  for(const response of [
    await post('https://sponsor.internal/open','{}'), await post(url+'?key=x','{}'),
    await post('https://holder.internal/grant','{}'),await post(url,'null'),await post(url,'[]'),
    await post(url,'{}',{origin:'https://example.org'}),await post(url,'{}',{'content-type':'text/plain'}),
    await post(url,'{}',{authorization:'Bearer private'}),await post(url,'bad'),
    await post(url,JSON.stringify({val:'x'.repeat(131072)})),await binding.fetch(new Request(url)),
    await post(url,'{"fail":true}'),
  ]) {
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({state:'refused'});
  }
  expect(calls).toBe(2);
});
