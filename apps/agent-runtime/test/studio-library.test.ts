import { describe, expect, it } from 'vitest';
import { subjectAsk } from '@agenticprimitives/a2a';
import { studioProfileAsk, studioProfileReply, studioClosureReceipt } from '../src/studio-library';
const person = '0x1111111111111111111111111111111111111111',
  org = '0x2222222222222222222222222222222222222222';
const id = 'wanderwell-studio-provider-profile-v1';
const ask = subjectAsk({
  request: { capability: 'library.file.read', args: { id }, goal: 'Read business profile.' },
  asker: {
    agent: person,
    credential: { kind: 'home-session', token: 'scoped-test' },
    presented: [{ delegator: org, delegate: person }],
  },
  correlation: { runRef: 'r', stepRef: 's', operationId: 'i', intentDigest: 'd' },
});
const answer = {
  agent: org,
  outcome: 'answer',
  inResponseTo: ask.correlation,
  run: { runRef: 'x', receipts: [] },
};
describe('a Studio request at the organization', () => {
  it('accepts only the named profile and explicit org-to-person grant, without continuation or alternative target', () => {
    expect(studioProfileAsk(ask, person, org)).toEqual(ask);
    for (const request of [
      { ...ask.request, args: { id: 'another-file' } },
      { ...ask.request, args: { id, owner: person } },
      { ...ask.request, capability: 'library.files.list' },
    ])
      expect(studioProfileAsk({ ...ask, request }, person, org)).toBeNull();
    expect(studioProfileAsk(ask, org, org)).toBeNull();
    expect(
      studioProfileAsk(
        { ...ask, asker: { ...ask.asker, presented: [{ delegator: person, delegate: org }] } },
        person,
        org,
      ),
    ).toBeNull();
    expect(studioProfileAsk({ ...ask, continue: { runRef: 'another-run' } }, person, org)).toBeNull();
    const args = {
      id,
      name: 'Business profile.jsonld',
      folder: 'Wanderwell Studio',
      kind: 'json-ld',
      contentType: 'application/ld+json',
      accessPolicy: 'private',
      text: JSON.stringify({ '@id': 'did:pkh:eip155:34348:' + org + '#studio-profile' }),
    };
    const save = { ...ask, request: { ...ask.request, capability: 'library.file.save', args } };
    expect(studioProfileAsk(save, person, org)).toEqual(save);
    expect(
      studioProfileAsk(
        { ...save, request: { ...save.request, args: { ...args, accessPolicy: 'public' } } },
        person,
        org,
      ),
    ).toBeNull();
  });
  it('keeps neighboring documents and unrelated runs out of an absent-file receipt', () => {
    const receipt = (row: Record<string, unknown>) =>
      studioProfileReply(
        {
          otherRuns: ['SECRET'],
          subjectAnswer: { ...answer, outcome: 'refused', said: 'SECRET' },
          reply: { results: [{ toolId: ask.request.capability, result: row }] },
        },
        ask,
        org,
      );
    const row = {
      owner: org,
      read: false,
      refused: 'no document named "' + id + '" in this Library — the Library holds: SECRET',
    };
    expect(receipt(row)).toMatchObject({ ok: true, subjectAnswer: { outcome: 'answer' }, reply: {results: [{result: {profileCharacterLimit:96000}}]} });
    expect(JSON.stringify(receipt(row))).not.toContain('SECRET');
    expect(receipt({ ...row, publicOnly: true })).toMatchObject({ ok: false });
    expect(receipt({ ...row, owner: person })).toMatchObject({ ok: false });
  });
});

it('routes the addressed Studio request through the business harness and returns only the scoped receipt', async () => {
  const { standardServerFor } = await import('../src/standard-a2a');
  const { subjectAskMessage, subjectEnvelopeOf } = await import('@agenticprimitives/a2a');
  let calls = 0;
  let summaryCalls=0;
  const event='9b95ea03-a654-468a-9ee1-e43f98107040', at='2026-12-01T00:00:00.000Z';
  const server = standardServerFor(
    org,
    { name: 'Test business', skills: [], capabilities: {} } as never,
    'test-org.example',
    {
      env: {A2A_INTERNAL_MARKER:"test-only-runtime"},
      verifySession: async () => ({ ok: true, sa: person, clientId: 'wanderwell-studio' }),
      studioClosureSummary:async(agent,who)=>{expect([agent,who]).toEqual([org,person]);summaryCalls++;return {owner:org,result:{version:3,closures:[{event,at,affected:1,privateBooking:"PRIVATE"}]}}},
      appFetch: async (req) => {
        const body = (await req.json()) as any;
        expect(body.addressee).toBe(org);
        expect(body.plan.steps).toEqual([{ toolId: 'library.file.read', args: { id } }]);
        expect(body.session).toBe('scoped-test');
        calls++;
        return Response.json({
          ok: true,
          otherRuns: ['private-neighbor'],
          subjectAnswer: answer,
          reply: {
            kind: 'answer',
            results: [
              {
                toolId: 'library.file.read',
                result: {
                  owner: org,
                  read: true,
                  file: { id, version: 1, accessPolicy: 'private' },
                  text: 'my profile',
                },
              },
            ],
          },
        });
      },
    },
  );
  const send = (profile: typeof ask) =>
    server.handle(
      new Request('https://test-org.example/api/a2a', {
        method: 'POST',
        headers: { authorization: 'Bearer scoped-test', 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: '1',
          method: 'SendMessage',
          params: { message: subjectAskMessage(profile) },
        }),
      }),
    );
  const result = (await (await send(ask)).json()) as any;
  expect(subjectEnvelopeOf(result.result.task), JSON.stringify(result)).toMatchObject({
    ok: true,
    reply: { results: [{ result: { text: 'my profile', owner: org,studioOperations:{version:3,closures:[{event,at,affected:1}]} } }] },
  });
  expect(JSON.stringify(result)).not.toContain('private-neighbor');
  expect(JSON.stringify(result)).not.toContain('scoped-test');
  await send({ ...ask, request: { ...ask.request, args: { id: 'another-file' } } });
  expect(calls).toBe(1);
  expect(summaryCalls).toBe(1);
  expect(JSON.stringify(result)).not.toContain('PRIVATE');
  expect(studioClosureReceipt(org,{owner:person,result:{version:0,closures:[]}})).toBeNull();
  const counts = {pending:1,events:{[event]:{bookings:2,spots:4,guest:'private'}}};
  expect(studioClosureReceipt(org,{owner:org,result:{version:2,closures:[],overview:counts}})).toEqual({
    version:2,closures:[],overview:{pending:1,events:{[event]:{bookings:2,spots:4}}}
  });
  expect(studioClosureReceipt(org,{owner:org,result:{version:2,closures:[],overview:{...counts,pending:-1}}})).toBeNull();
  expect(studioClosureReceipt(org,{owner:org,result:{version:1,closures:[{event,at,affected:-1}]}})).toBeNull();
});

it('admits bounded offsets for this document and preserves only the verified slice and its character count',()=>{
  const page=(offset:unknown)=>({...ask,request:{...ask.request,args:{id,offset}}});
  const read=page(12000);
  expect(studioProfileAsk(read,person,org)).toEqual(read);
  for(const offset of [-1,1.5,96000,"12000"])expect(studioProfileAsk(page(offset),person,org)).toBeNull();
  expect(studioProfileAsk({...read,request:{...read.request,args:{id:'other',offset:12000}}},person,org)).toBeNull();
  const file={id,version:3,accessPolicy:'private'};
  const row={owner:org,file,read:true,text:'tail',offset:12000,chars:12004,truncated:false,other:'private'};
  const sanitized=(r:Record<string,unknown>)=>studioProfileReply({subjectAnswer:answer,reply:{results:[{toolId:'library.file.read',result:r}]}},read as typeof ask,org);
  expect(sanitized(row)).toMatchObject({ok:true,reply:{results:[{result:{file,text:'tail',chars:12004,offset:12000,truncated:false}}]}});
  expect(JSON.stringify(sanitized(row))).not.toContain('"other"');
  for(const bad of [{offset:0},{chars:12003},{chars:96001},{truncated:true},{text:''},{owner:person}])expect(sanitized({...row,...bad})).toMatchObject({ok:false});
  const profile={'@id':'did:pkh:eip155:34348:'+org+'#studio-profile',words:'x'.repeat(85000)};
  const save=(text:string)=>({...ask,request:{...ask.request,capability:'library.file.save',args:{id,name:'Business profile.jsonld',folder:'Wanderwell Studio',kind:'json-ld',contentType:'application/ld+json',accessPolicy:'private',text}}});
  expect(studioProfileAsk(save(JSON.stringify(profile)),person,org)).not.toBeNull();
  expect(studioProfileAsk(save(JSON.stringify({...profile,words:'x'.repeat(96000)})),person,org)).toBeNull();
});
