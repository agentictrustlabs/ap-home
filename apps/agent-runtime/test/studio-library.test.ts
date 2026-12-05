import { describe, expect, it } from 'vitest';
import { subjectAsk } from '@agenticprimitives/a2a';
import { studioProfileAsk, studioProfileReply, studioClosureReceipt, studioProfileCapture, studioReadCapture, type StudioReadRequest } from '../src/studio-library';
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

it('returns the rest of a verified private revision only to a Studio reader requesting complete delivery', async()=>{
  const { standardServerFor } = await import('../src/standard-a2a');
  const { subjectAskMessage, subjectEnvelopeOf } = await import('@agenticprimitives/a2a');
  const text='x'.repeat(11999)+'🌿'+'the private remainder'.repeat(2000);
  const bytesB64=Buffer.from(text).toString('base64');
  const {libraryInvoker} = await import('../src/library-tools');
  const reads:string[]=[];
  let artifactVersion=2;
  const head={owner:org,read:true,file:{id,accessPolicy:'private',version:2},text:text.slice(0,12000),chars:text.length,truncated:true};
  const server=standardServerFor(org,{name:'Studio test business',skills:[],capabilities:{}} as never,'test-org.example',{
    env:{A2A_INTERNAL_MARKER:'test-only-runtime'},
    verifySession:async()=>({ok:true,sa:person,clientId:'wanderwell-studio'}),
    appFetch:async(req)=>{
      const capture=(req as StudioReadRequest)[studioReadCapture];
      const read=async(_org:string,key:string)=>{
        expect(_org).toBe(org);
        reads.push(key);
        if(key==='content.catalog')return [{...head.file,name:'Business profile.jsonld',kind:'json-ld'}];
        if(key==='content.artifact.'+id)return {id,version:artifactVersion,accessPolicy:'private',bytesB64};
        throw Error('Unexpected record');
      };
      const result=await libraryInvoker({readSubjectRecord:capture?capture.observe(read):read,
        stewardOf:async(who,business)=>({steward:who===person&&business===org,because:'verified test wire'})},
        org,person)('library.file.read',{id},{} as never);
      expect(JSON.stringify(result)).not.toContain('the private remainder');
      return Response.json({subjectAnswer:answer,reply:{results:[{toolId:'library.file.read',result}]}});

    }
  });
  const invoke=async(complete:boolean)=>{
    const message=subjectAskMessage(ask);
    if(complete)message.metadata={...message.metadata,studioProfileDelivery:'complete-v1'};
    const response=await server.handle(new Request('https://test-org.example/api/a2a',{method:'POST',
      headers:{authorization:'Bearer scoped-test','content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:'read',method:'SendMessage',params:{message}})}));
    return (await response.json() as any).result.task;
  };
  const legacy=await invoke(false);
  expect(JSON.stringify(legacy)).not.toContain('private remainder');
  const full=await invoke(true);
  expect(subjectEnvelopeOf(full)).toMatchObject({reply:{results:[{result:{...head,studioRemainder:text.slice(12000)}}]}});
  expect(reads.sort()).toEqual(['content.artifact.'+id,'content.artifact.'+id,'content.catalog','content.catalog']);
  artifactVersion=1;
  const invalid=await invoke(true);
  expect(invalid.status.state).toBe('TASK_STATE_FAILED');
  expect(JSON.stringify(invalid)).not.toContain('private remainder');
});

it('binds the complete receipt to the exact artifact, private catalog revision, verified owner, prefix and size', async()=>{
  const text='x'.repeat(12000)+'end', bytesB64=btoa(text);
  const row={owner:org,read:true,truncated:true,chars:text.length,text:text.slice(0,12000),file:{id,version:1,accessPolicy:'private'}};
  const good={id,version:1,bytesB64,accessPolicy:'private'};
  for(const change of [{id:'neighbor'},{version:2},{accessPolicy:'public'},{bytesB64:btoa('q'+text.slice(1))},{bytesB64:btoa(text+'x')}]) {
    const capture=studioProfileCapture(org);
    await capture.observe(async()=>({...good,...change}))(org,'content.artifact.'+id);
    expect(()=>capture.remainder(row)).toThrow();
  }
  const capture=studioProfileCapture(org);
  await capture.observe(async()=>good)(person,'content.artifact.'+id);
  expect(capture.remainder(row)).toBeUndefined();
  await capture.observe(async()=>good)(org,'content.artifact.'+id);
  for(const change of [{owner:person},{file:{...row.file,id:'other'}},{file:{...row.file,accessPolicy:'public'}},{offset:12000},{chars:96001}])
    expect(()=>capture.remainder({...row,...change})).toThrow();
  expect(capture.remainder({...row,read:false})).toBeUndefined();
  expect(capture.remainder(row)).toBe('end');
});
