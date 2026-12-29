import { describe, it, expect, vi } from 'vitest';
import { forwardPerson, handlePersonInteraction } from '../src/person-interactions.js';

const origin = 'https://ap1.agenticprimitives.net', agent = '0x' + 'ab'.repeat(20);
const other = '0x' + 'cd'.repeat(20), session = '0x' + 'ef'.repeat(32);
const cookie = '__Host-ap-private=' + agent + '.' + session;
const config = { ESTATE_ID: 'ap1-estate', CHAIN_ID: '3432073', FEDERATED_HOME_ORIGIN: origin };
const profile = { recordType: 'impact-profile' };
function fixture() {
  const interact = vi.fn();
  const env = { ...config, PERSON_ACCESS: { interact } };
  async function send(op: string, body: unknown, extra: Record<string,string> = {}, query = '') {
    const req = new Request('https://runtime/interactions/' + agent + '/' + op + query, {
      method: 'POST', body: JSON.stringify(body), headers: {
        cookie: 'other=cookie; ' + cookie, origin, 'content-type': 'application/json',
        'x-home-agent': agent, 'x-home-private': 'reserved-v1', 'sec-fetch-site': 'same-origin', ...extra,
      },
    });
    const res = await forwardPerson(req, env, agent, op, r => {
      expect(r.headers.get('cookie')).toEqual(cookie);
      return handlePersonInteraction(r, env, agent, op);
    });
    expect(res.headers.get('cache-control')).toContain('no-store');
    const payload = await res.json();
    expect(JSON.stringify(payload)).not.toContain(session);
    if (!res.ok) expect(payload).toEqual({ok:false, error:'person_interaction_unavailable'});
    return res.status;
  }
  return { send, interact, env };
}
describe('Person Interactions on an undeployed account', () => {
  it('keeps enrollment evidence and storage internal, and requires explicit issuer enablement', async () => {
    const { interact, send } = fixture();
    for (const op of ['enroll.begin', 'enroll.current', 'enroll.store']) expect(await send(op, {})).toBe(403);
    expect(await send('member.check', {agent: other})).toBe(403);
    expect(await send('member.check', {op: 'enroll.current'})).toBe(403);
    expect(await send('member.issue', {nonce: session, credential: 'fake'})).toBe(403);
    expect(await send('member.prepare', {})).toBe(403);
    expect(await send('member.check', {})).toBe(200);
    expect(interact).not.toHaveBeenCalled();
  });

  it('pins the owner and estate and binds the reply to the exact operation and revision', async () => {
    const { interact, send } = fixture();
    interact.mockResolvedValueOnce({ok:true,record:null,revision:0});
    expect(await send('record.get', profile)).toBe(200);
    expect(interact).toHaveBeenCalledExactlyOnceWith({agent,session,chainId:3432073,iss:origin,command:{ op:'record.get', ...profile }});
    const put = {...profile,record:{v:1,contact:{firstName:'Test'}},revision:0};
    interact.mockResolvedValueOnce({ok:true,revision:1});
    expect(await send('record.put', put)).toBe(200);
    for (const answer of [null,{ok:true,revision:2},{ok:true,revision:1,record:null}, {ok:true,revision:1,session}]) {
      interact.mockResolvedValueOnce(answer);
      expect(await send('record.put', put)).toBe(403);
    }
    interact.mockRejectedValueOnce(Error(session));
    expect(await send('profile.status',{})).toBe(403);
  });
  it('admits only the empty profile opening and a current positive acknowledgement', async () => {
    const { send, interact } = fixture();
    const op = 'profile.open', now = Math.floor(Date.now() / 1000);
    for (const body of [{ op }, { confirm: true }, { signature: session }, { recordType: 'impact-profile' }])
      expect(await send(op, body)).toBe(403);
    expect(await send(op, {}, { origin: 'https://other.example' })).toBe(403);
    expect(await send(op, {}, { authorization: 'Bearer other' })).toBe(403);
    expect(interact).not.toHaveBeenCalled();
    interact.mockResolvedValueOnce({ op, enabled: true, expires: now + 600 });
    expect(await send(op, {})).toBe(200);
    expect(interact).toHaveBeenCalledExactlyOnceWith({ agent, session, chainId: 3432073, iss: origin, command: { op } });
    const manual = { op: 'profile.status', enabled: false, expires: null, manual: true };
    interact.mockResolvedValueOnce(manual);
    expect(await send('profile.status', {})).toBe(200);
    for (const response of [manual, { op, enabled: true, expires: now - 1 }, { op, enabled: false, expires: null },
      { op, enabled: true, expires: now + 600, manual: true }]) {
      interact.mockResolvedValueOnce(response);
      expect(await send(op, {})).toBe(403);
    }
  });
  it('blocks account or origin confusion, duplicate sessions, mixed credentials and arbitrary commands', async () => {
    const { send, interact, env } = fixture();
    const headers: Record<string, string>[] = [{origin:'https://other.example'}, {cookie:''}, {cookie:cookie+'; '+cookie},
      {cookie:cookie.replace(agent,other)}, {'x-home-agent':other}, {'x-home-private':''},
      {'sec-fetch-site':'cross-site'}, {authorization:'Bearer other'}, {'content-type':'text/plain'}];
    for (const h of headers) {
      expect(await send('record.get',profile,h)).toBe(403);
    }
    for (const body of [null, [],{op:'record.put',...profile},{...profile,agent:other},{...profile,key:session},
      {recordType:'another'},'x'.repeat(350000)]) expect(await send('record.get',body)).toBe(403);
    expect(await send('record.get',profile,{},'?extra=1')).toBe(403);
    expect(await send('internal.record.get',profile)).toBe(403);
    expect(await send('personal.record',{command:{action:'save',kind:'profile',record:{id:crypto.randomUUID(),title:'a',body:'b',revision:0}}})).toBe(403);
    env.ESTATE_ID = 'another';
    expect(await send('record.get',profile)).toBe(403);
    expect(interact).not.toHaveBeenCalled();
  });
  it('checks record identity, exact contents and acknowledgments including a full personal record', async () => {
    const { send, interact } = fixture();
    const kind='note', id=crypto.randomUUID(), note={id,title:'Test',body:'🪴'.repeat(8192),revision:0};
    const stored={...note,revision:1}, meta={id,title:'Test',revision:1};
    const save={action:'save',kind,record:note}, get={action:'get',kind,id}, list={action:'list',kind}, remove={action:'remove',kind,id,revision:1};
    for(const [command, result, status] of [
      [save,{...save,record:stored},200],[get,{action:'get',kind,record:stored},200],
      [list,{...list,records:[meta]},200],[remove,{action:'remove',kind,id},200],
      [save,{...save,record:{...stored,revision:3}},403],[save,{...save,record:{...stored,body:'changed'}},403],
      [get,{action:'get',kind:'contact',record:stored},403],[get,{action:'get',kind,record:{...stored,id:crypto.randomUUID()}},403],
      [list,{...list,records:[stored]},403],[list,{...list,records:[meta,meta]},403],
      [remove,{action:'remove',kind,id:crypto.randomUUID()},403],
    ] as const) {
      interact.mockResolvedValueOnce({op:'personal.record',result});
      expect(await send('personal.record',{command})).toBe(status);
    }
  });
  it('refuses malformed, mismatched, expired or private grant replies', async () => {
    const { send, interact } = fixture();
    const now=Math.floor(Date.now()/1000), grant='0x'+'12'.repeat(32);
    const command={action:'delegate',delegate:other,displayName:'Test',confirm:true};
    const record={delegate:other,grant,expires:now+300};
    for(const over of [{delegate:agent},{expires:now},{expires:now+950},{grant:session}]) {
      interact.mockResolvedValueOnce({op:'personal.grant',result:{action:'delegate',record:{...record,...over}}});
      expect(await send('personal.grant',{command})).toBe(403);
    }
    for(const displayName of ['  ', 'Test '+session]) {
      interact.mockResolvedValueOnce({op:'personal.grant',result:{action:'read',displayName}});
      expect(await send('personal.grant',{command:{action:'read',owner:other,grant}})).toBe(403);
    }
  });
});
