// THE LIBRARY'S RECORDS, SERVED FROM THE PRINCIPAL'S OBJECT. Every Library act read the catalog (and a document's record)
// from the vault — ~1 s a round trip, twice a save. Every write of them passes through this object's `writeDoc`, so the
// runtime's internal read is answered from what was last written or read here, for a minute. A failed write drops the
// entry; records outside the Library are always read from the vault.
import { describe, it, expect } from 'vitest';
import {withRealAudit} from './helpers/audit-store.js';
import { InteractionsDO, type InteractionsDeps, REQUIRED_SCOPES } from '../src/interactions-do.js';
import { buildVaultRecordScopeCaveat } from '@agenticprimitives/delegation';

const PERSON = '0x1111111111111111111111111111111111111111';
const MARKER = 'test-internal-marker';

function world(studioBinding?:import('../src/studio-operations').StudioBinding) {
  const records = new Map<string, unknown>();
  const reads: string[] = [];
  const batches:string[][]=[];
  const fail = { write: false };
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const deps: InteractionsDeps = {
    async erc1271() { return true; },
    async vaultTool(_g, tool, args) {
      const a = args as { recordType?: string; data?: unknown };
      if (tool === 'set_vault_record') {
        if (fail.write) return new Response(JSON.stringify({ error: 'vault refused' }), { status: 500 });
        records.set(String(a.recordType), a.data);
        return ok({ ok: true });
      }
      if (tool === 'get_vault_records') {
        const keys=(args as {recordTypes:string[]}).recordTypes;
        batches.push(keys);
        return ok({ok:true,owner:PERSON,records:Object.fromEntries(keys.map(k=>[k,records.get(k)??null]))});
      }
      if (tool === 'get_vault_record') { reads.push(String(a.recordType)); return ok({ ok: true, data: records.get(String(a.recordType)) ?? null }); }
      return ok({ ok: true, records: [] });
    },
  };
  const cav = buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: [...REQUIRED_SCOPES], ops: ['read', 'write'] }] as never);
  const grant = { delegator: PERSON, delegate: '0x4444444444444444444444444444444444444444', authority: `0x${'0'.repeat(64)}`, caveats: [{ enforcer: cav.enforcer, terms: cav.terms, args: '0x' }], salt: '0', signature: `0x${'ab'.repeat(65)}` };
  const m = new Map<string, unknown>([['state', { grant }]]);
  // Only the runtime's audit transport is stubbed here. The separately tested vault operation
  // still passes through the real authority boundary and its per-agent writer.
  const audit=withRealAudit({A2A_INTERNAL_MARKER:MARKER});
  const obj = new InteractionsDO(
    { storage: { async get(k: string) { return m.get(k); }, async put(k: string, v: unknown) { m.set(k, v); }, async delete(k: string) { m.delete(k); } } } as never,
    { RPC_URL: 'https://rpc.test', CHAIN_ID: '84532', MCP_URL: 'https://mcp.test', A2A_INTERNAL_MARKER: MARKER, WANDERWELL_STUDIO: studioBinding, ...audit } as never,
    deps,
  );
  const op = async (name: string, body: Record<string, unknown>) =>
    (await (await obj.fetch(new Request(`https://do/interactions/${PERSON}/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ap-internal': MARKER }, body: JSON.stringify(body) }))).json()) as Record<string, unknown>;
  return { records, reads, batches, fail, op };
}

describe("the person's Library records, served from their object", () => {
  it('answers a read after a write without asking the vault', async () => {
    const w = world();
    expect((await w.op('internal.coordination.vaultWrite', { recordType: 'content.catalog', record: [{ id: 'a' }] })).ok).toBe(true);
    const r = await w.op('internal.coordination.vaultRead', { recordType: 'content.catalog' });
    expect(r.data).toEqual([{ id: 'a' }]);
    expect(w.reads.filter((x) => x === 'content.catalog')).toHaveLength(0);
  });

  it('reads the vault once, then answers from memory', async () => {
    const w = world();
    w.records.set('content.artifact.art-1', { bytesB64: 'eA==' });
    await w.op('internal.coordination.vaultRead', { recordType: 'content.artifact.art-1' });
    await w.op('internal.coordination.vaultRead', { recordType: 'content.artifact.art-1' });
    expect(w.reads.filter((x) => x === 'content.artifact.art-1')).toHaveLength(1);
  });

  it('drops the entry when a write fails, so the next read goes to the vault', async () => {
    const w = world();
    await w.op('internal.coordination.vaultWrite', { recordType: 'content.catalog', record: [{ id: 'a' }] });
    w.fail.write = true;
    await w.op('internal.coordination.vaultWrite', { recordType: 'content.catalog', record: [{ id: 'b' }] });
    w.fail.write = false;
    const r = await w.op('internal.coordination.vaultRead', { recordType: 'content.catalog' });
    expect(w.reads.filter((x) => x === 'content.catalog')).toHaveLength(1);
    expect(r.data).toEqual([{ id: 'a' }]);
  });

  it('never caches a record outside the Library', async () => {
    const w = world();
    w.records.set('conversation.recent', { turns: [] });
    await w.op('internal.coordination.vaultRead', { recordType: 'conversation.recent' });
    await w.op('internal.coordination.vaultRead', { recordType: 'conversation.recent' });
    expect(w.reads.filter((x) => x === 'conversation.recent')).toHaveLength(2);
  });
});

it("serializes simultaneous class reservations through the same addressed vault writer",async()=>{
  const {studioProfileKey,studioLedgerKey}=await import("../src/studio-operations");
  let inflight=0,peak=0;
  const w=world({execute:async i=>{
    peak=Math.max(peak,++inflight);
    await new Promise(resolve=>setTimeout(resolve,1));
    inflight--;
    const n=Number((i.record as {version?:number}|null)?.version??0);
    if(n===2)return {ok:false,error:{code:"class_full",message:"This class is full.",status:409}};
    return {ok:true,result:{spots:1},record:{"@id":"did:pkh:eip155:34348:"+PERSON+"#studio-operations","@type":"https://example.org/wanderwell/ontology#ProviderOperationsRecord",version:n+1}};
  }});
  w.records.set(studioProfileKey,{bytesB64:btoa("profile verified by the product binding")});
  const requests=Array.from({length:12},(_,n)=>w.op("internal.studio.operations",{role:"guest",capability:"wanderwell.reserve.studio.spots",args:{attempt:String(n)}}));
  const results=await Promise.all(requests);
  expect(results.every(row=>!Object.hasOwn(row,"calendarTiming"))).toBe(true);
  expect(peak).toBe(1);expect(results.filter(r=>r.result)).toHaveLength(2);
  expect(results.filter(r=>(r.error as {code?:string})?.code==="class_full")).toHaveLength(10);
  expect(w.records.get(studioLedgerKey)).toMatchObject({version:2});
});

it("loads the private Calendar from the business MCP in one scoped batch with a fresh revision on each request",async()=>{
  const {calendarCapability,calendarRecordKeys,studioProfileId,studioProfileKey,studioLedgerKey}=await import('../src/studio-calendar');
  const text=JSON.stringify({'@id':'did:pkh:eip155:34348:'+PERSON+'#studio-profile','@type':'https://example.org/wanderwell/ontology#ActivityProviderProfile',name:'WanderWell'});
  const person='0x'+'2'.repeat(40);
  const binding={execute:async(input:import('../src/studio-operations').StudioOperation & {profileText:string;record:unknown})=>{
    expect(input).toMatchObject({org:PERSON,person,role:'steward',capability:'wanderwell.get.studio.desk',args:{business:PERSON},profileText:text});
    return {ok:true,result:{version:Number((input.record as {version:number}).version),bookings:[{id:'booking'}],signIns:[]}};
  }};
  const w=world(binding);
  const head={id:studioProfileId,kind:'json-ld',accessPolicy:'private',version:4};
  w.records.set('content.catalog',[head,{id:'unrelated',privateNotes:'adjacent-private'}]);
  w.records.set(studioProfileKey,{...head,bytesB64:btoa(text)});
  w.records.set(studioLedgerKey,{version:2,private:'raw-ledger-data'});
  const input={capability:calendarCapability,role:'steward',person,args:{business:PERSON}};
  const first=await w.op('internal.studio.operations',input);
  expect(first).toMatchObject({ok:true,owner:PERSON,result:{version:4,profileCharacterLimit:96000,profileText:text,desk:{version:2,bookings:[{id:'booking'}]}}});
  expect(first.calendarTiming).toEqual({vaultBatchMs:expect.any(Number),projectionMs:expect.any(Number)});
  expect(JSON.stringify(first)).not.toMatch(/raw-ledger-data|adjacent-private|bytesB64/);
  const refused=await w.op('internal.studio.operations',{...input,args:{business:person},calendarTiming:{bogus:'do-not-return'}});
  expect(refused.error).toMatchObject({status:403});
  expect(refused).not.toHaveProperty('calendarTiming');
  w.records.set(studioLedgerKey,{version:3,private:'updated'});
  expect(await w.op('internal.studio.operations',input)).toMatchObject({result:{desk:{version:3}}});
  expect(w.batches).toEqual([[...calendarRecordKeys],[...calendarRecordKeys]]);
  expect(w.reads).toEqual([]);
});
