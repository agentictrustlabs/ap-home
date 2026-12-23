import { describe, expect, it, vi } from 'vitest';
import { onRequestGet } from './handler';

const origin = 'https://estate.example.invalid';
const iat = Math.floor(Date.now()/1000)-10;
const verified = () => ({
  iss:origin, sub:'eip155:34348:0x'+'a'.repeat(40), iat, exp:iat+300, assurance:'onchain-confirmed',
  principal:{kind:'oidc',id:'opaque',role:'custody-grade'},
});
let auth = verified();
// Leave the real Home sign-out and audience checks wired. No keys or private data.
vi.mock('../_lib/server-broker', () => ({
  getServer: async () => ({ jwks:{}, directory:undefined }),
  json: (x:unknown,status:number) => Response.json(x,{status}),
}));
vi.mock('@agenticprimitives/connect', async importOriginal => ({
  ...await importOriginal<typeof import('@agenticprimitives/connect')>(),
  importJwks: async()=>[],
  verifyAgentSession: async (token:string, options:{isRevoked:(s:typeof auth)=>Promise<boolean>}) =>
    token==='verified' && !await options.isRevoked(auth)
      ? {ok:true,session:auth} : {ok:false,reason:'rejected'},
}));
function read(get: () => Promise<string|null>, query='') {
  return onRequestGet({request:new Request(origin+'/me/holder-session'+query,{
    headers:{authorization:'Bearer verified'},
  }),env:{AUTH_CODES:{get}}} as never);
}

describe('private mailbox sign-out check',()=>{
  it('checks only the verified bearer and never returns a profile',async()=>{
    auth=verified();
    const get=vi.fn(async()=>null);
    const result=await read(get);
    expect(result.status).toBe(204);
    expect(await result.text()).toBe('');
    expect(result.headers.get('cache-control')).toContain('no-store');
    expect(result.headers.get('x-ap-session-exp')).toBe(String(auth.exp));
    expect(get.mock.calls).toEqual([['sso-signed-out:' + auth.sub.slice(-42)]]);
    expect((await read(get,'?token=other')).status).toBe(401);
    expect(get).toHaveBeenCalledTimes(1);
  });
  it('refuses sign-out at the same second, a different estate, a demo actor and login-only sessions',async()=>{
    auth=verified();
    expect((await read(async()=>String(iat))).status).toBe(401);
    for (const change of [{iss:'https://elsewhere.example.invalid'},{sub:'eip155:321:0x'+'a'.repeat(40)},
      {principal:{...auth.principal,madeBy:'demo-persona'}},{principal:{...auth.principal,role:'login-grade'}},
      {assurance:'asserted'},{exp:iat}]) {
      auth={...verified(),...change};
      expect((await read(async()=>null)).status).not.toBe(204);
    }
  });
});
