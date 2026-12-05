import { describe, expect, it, vi } from "vitest";
import {
  businessOperation,
  studioLedgerKey,
  studioProfileKey,
  type StudioOperation,
} from "../src/studio-operations";
import { scopedAttendanceWrite } from "../src/studio-team";

const org = "0x" + "a".repeat(40),
  person = "0x" + "1".repeat(40);
const base = "did:pkh:eip155:34348:" + org;
const record = {
  "@id": base + "#studio-operations",
  "@type": "https://example.org/wanderwell/ontology#ProviderOperationsRecord",
  version: 1,
};
const operation: StudioOperation = {
  org,
  role: "guest",
  capability: "wanderwell.save.studio.reservation",
  args: {},
};
const profile = { bytesB64: btoa("an addressed profile") };
describe("the addressed institution stores its own Studio register", () => {
  it("derives the public page from current closure records and rejects unexpected writes from queries", async () => {
    const read = vi.fn(async () => profile),
      write = vi.fn();
    const lookup = { ...operation, capability: "wanderwell.get.studio.provider" };
    const binding = { execute: vi.fn(async () => ({ ok: true, result: { name: "Public" } })) };
    expect(await businessOperation(lookup, binding, read, write)).toEqual({
      owner: org,
      result: { name: "Public" },
    });
    expect(read.mock.calls).toEqual([[studioLedgerKey], [studioProfileKey]]);
    expect(
      await businessOperation(lookup, { execute: async () => ({ ok: true, record }) }, read, write),
    ).toMatchObject({ error: { code: "unexpected_write" } });
    expect(write).not.toHaveBeenCalled();
  });
  it("reads the profile and booking register in one round and waits for both before answering", async () => {
    let finish!: (value:unknown)=>void;
    const pending = new Promise(resolve=>{finish=resolve});
    const read = vi.fn(async (key:string)=>key===studioLedgerKey ? pending : profile);
    const binding = {execute:vi.fn(async()=>({ok:true,result:{}}))};
    const result=businessOperation({...operation,capability:"wanderwell.get.studio.provider"},binding,read,vi.fn());
    expect(read.mock.calls).toEqual([[studioLedgerKey],[studioProfileKey]]);
    expect(binding.execute).not.toHaveBeenCalled();
    finish(null);
    expect(await result).toMatchObject({owner:org,result:{}});
  });
  it("pins the record to the addressed business and verifies its committed revision before issuing the receipt", async () => {
    const store = new Map<string, unknown>([[studioProfileKey, profile]]);
    const read = async (key: string) => store.get(key),
      write = vi.fn(async (key: string, data: unknown) => {
        store.set(key, data);
      });
    const binding = { execute: vi.fn(async () => ({ ok: true, record, result: { id: "receipt" } })) };
    expect(await businessOperation(operation, binding, read, write)).toEqual({
      owner: org,
      result: { id: "receipt" },
    });
    expect(binding.execute).toHaveBeenCalledWith({
      ...operation,
      profileText: "an addressed profile",
      record: undefined,
    });
    expect([...store.keys()]).toEqual([studioProfileKey, studioLedgerKey]);
    expect(await businessOperation(operation, binding, read, write)).toMatchObject({
      error: { code: "invalid_revision" },
    });
    const changed = { ...record, version: 2, "@id": base + "#other" };
    expect(
      await businessOperation(
        operation,
        { execute: async () => ({ ok: true, record: changed }) },
        read,
        write,
      ),
    ).toMatchObject({ error: { code: "invalid_revision" } });
    expect(
      await businessOperation(
        { ...operation, capability: "wanderwell.get.studio.desk" },
        binding,
        read,
        write,
      ),
    ).toMatchObject({ error: { status: 403 } });
    expect(write).toHaveBeenCalledTimes(1);
  });
  it("validates staff attendance on the canonical JSON-LD nodes with stable document key ordering", () => {
    const id = "859d73cc-5f2f-4ec5-8c29-6d3dab197093";
    const staff = base + "#plan-a";
    const row = {
      "@id": base + "#booking-" + id,
      "@type": ["Visit", "Confirmation"],
      status: "confirmed",
      staff: [staff],
      terms: "Private terms",
    };
    const prior = {
      ...record,
      "@context": { staff: { "@type": "@id" } },
      signIns: [{ reader: "did:pkh:eip155:34348:" + person, professional: staff, active: true }],
      bookings: [row],
    };
    const next = {
      ...prior,
      version: 2,
      bookings: [{ ...row, status: "completed", history: [{ action: "complete" }] }],
    };
    const args = { version: 1, id, action: "complete" };
    expect(scopedAttendanceWrite(prior, next, person, args)).toBe(true);
    expect(
      scopedAttendanceWrite(
        prior,
        { ...next, bookings: [{ ...next.bookings[0], terms: "changed" }] },
        person,
        args,
      ),
    ).toBe(false);
    expect(scopedAttendanceWrite(prior, next, org, args)).toBe(false);
  });
});

it.each(["wanderwell.get.studio.desk","wanderwell.get.studio.calendarworkspace"])("addresses %s with a Studio subject ask and returns its correlated business receipt without a harness run", async (capability) => {
  const { standardServerFor } = await import("../src/standard-a2a");
  const { subjectAsk, subjectAskMessage, subjectEnvelopeOf } = await import("@agenticprimitives/a2a");
  const token = "test-only-studio-session";
  const ask = subjectAsk({
    request: { capability, goal: "Open bookings", args: { business: org } },
    asker: {
      agent: person as `0x${string}`,
      credential: { kind: "home-session", token },
      presented: [{ delegator: org, delegate: person }],
    },
    correlation: { runRef: "r", operationId: "r", stepRef: "profile", intentDigest: "digest" },
  });
  const decision = vi.fn(async () => ({ owner: org, result: { version: 0, bookings: [], signIns: [] } }));
  const server = standardServerFor(
    org as `0x${string}`,
    { name: "Example", skills: [], capabilities: {} } as never,
    "example.runtime.test",
    {
      env: { A2A_INTERNAL_MARKER: "test-only-boundary" },
      verifySession: async () => ({ ok: true, sa: person as `0x${string}`, clientId: "wanderwell-studio" }),
      studioOperation: decision,
      appFetch: async () => {
        throw Error("Unexpected generic harness path");
      },
    },
  );
  const {isCalendarWorkspaceMessage}=await import('../src/studio-calendar');
  const rpc={jsonrpc:'2.0',method:'SendMessage',params:{message:subjectAskMessage(ask)}};
  expect(isCalendarWorkspaceMessage(JSON.stringify(rpc))).toBe(capability==='wanderwell.get.studio.calendarworkspace');
  expect(isCalendarWorkspaceMessage(JSON.stringify({...rpc,method:'GetExtendedAgentCard'}))).toBe(false);
  expect(isCalendarWorkspaceMessage(JSON.stringify({...rpc,params:{message:{parts:[{text:capability}]}}}))).toBe(false);
  const response = await server.handle(
    new Request("https://example.runtime.test/a2a", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "r",
        method: "SendMessage",
        params: { message: subjectAskMessage(ask) },
      }),
    }),
  );
  const body: any = await response.json();
  expect(decision).toHaveBeenCalledTimes(1);
  expect(subjectEnvelopeOf(body.result.task)).toMatchObject({
    ok: true,
    subjectAnswer: { agent: org, inResponseTo: { operationId: "r", runRef: "r", stepRef: "profile" } },
    reply: { results: [{ toolId: capability, result: { owner: org, result: { version: 0 } } }] },
  });
  expect(JSON.stringify(body)).not.toContain(token);
});

it("reads a closure summary from the addressed vault without opening its Library profile",async()=>{
  const capability="wanderwell.get.studio.closures", input:StudioOperation={org,person,role:"steward",capability,args:{business:org}};
  const write=vi.fn(), fetchLedger=vi.fn(async()=>null);
  expect(await businessOperation(input,undefined,fetchLedger,write)).toEqual({owner:org,result:{version:0,closures:[],bookingService:false}});
  expect(fetchLedger.mock.calls).toEqual([[studioLedgerKey]]);
  const existing=vi.fn(async()=>record), projection={version:1,closures:[]};
  const binding={readClosures:vi.fn(async()=>projection),execute:vi.fn()};
  expect(await businessOperation(input,binding,existing,write)).toEqual({owner:org,result:projection});
  expect(binding.readClosures).toHaveBeenCalledWith({org,record});
  expect(existing.mock.calls).toEqual([[studioLedgerKey]]);
  expect(await businessOperation({...input,role:"guest"},binding,existing,write)).toMatchObject({error:{status:403}});
  expect(binding.execute).not.toHaveBeenCalled();expect(write).not.toHaveBeenCalled();
});

it("rechecks the live session's sole leader on class attendance without a per-reservation staff claim",()=>{
  const id=crypto.randomUUID(), occ=crypto.randomUUID(), leader=crypto.randomUUID();
  const before={...record,"@context":{},signIns:[{active:true,reader:"did:pkh:eip155:34348:"+person,professional:base+"#plan-"+leader}],
    bookings:[{"@id":base+"#booking-"+id,"@type":["https://example.org/wanderwell/ontology#ClassSpotReservationLine"],staff:[],event:base+"#plan-"+occ,status:"confirmed"}]};
  const after={...before,version:2,bookings:[{...before.bookings[0]!,status:"completed",history:[]}]};
  const profile=(assigned:string)=>JSON.stringify({"@id":base+"#studio-profile","@context":{item:{"@id":base+"#plan-"}},"http://purl.org/dc/terms/relation":{"@included":[
    {"@id":"item:"+occ,"@type":["ww:ActivityOccurrence","ww:ClassSession"],"@reverse":{"ww:forOccurrence":[{"@type":"ww:ResourceAssignment","ww:assignedResource":{"@id":"item:"+assigned}}]}}
  ]}});
  expect(scopedAttendanceWrite(before,after,person,{version:1,id,action:"complete"},profile(leader))).toBe(true);
  expect(scopedAttendanceWrite(before,after,person,{version:1,id,action:"complete"},profile(crypto.randomUUID()))).toBe(false);
  expect(scopedAttendanceWrite(before,after,person,{version:1,id,action:"complete"})).toBe(false);
  expect(scopedAttendanceWrite(before,{...after,bookings:[{...after.bookings[0],event:"different"}]},person,{version:1,id,action:"complete"},profile(leader))).toBe(false);
});

it("restricts example import to a confirmed custodian of the addressed org before any vault reads",async()=>{
  const capability="wanderwell.apply.studio.examplebookings";
  const read=vi.fn(),write=vi.fn();
  const person="0x"+"3".repeat(40);
  const args={business:org,confirmed:true};
  for(const change of [{role:"team"},{role:"guest"},{person:undefined},{args:{...args,confirmed:false}},{args:{...args,business:person}}]) {
    const cmd={org,capability,role:"steward",args,person,...change} as StudioOperation;
    expect((await businessOperation(cmd,undefined,read,write)).error?.code).toBe("forbidden");
  }
  expect(read).not.toHaveBeenCalled();expect(write).not.toHaveBeenCalled();
});

it('awaits both independent live owner checks, never consults the vault on a denial, and rechecks each request',async()=>{
  const {verifiedStudioOwner}=await import('../src/studio-operations');
  const ask={request:{args:{business:org}},asker:{presented:[{delegator:org,delegate:person}]}} as never;
  const kind=Promise.withResolvers<string|null>(), grant=Promise.withResolvers<boolean>();
  const readType=vi.fn(()=>kind.promise),check=vi.fn(()=>grant.promise),open=vi.fn();
  const result=verifiedStudioOwner(org,ask,readType,check).then(ok=>{if(ok)open();return ok});
  expect(readType).toHaveBeenCalledTimes(1);expect(check).toHaveBeenCalledExactlyOnceWith({delegator:org,delegate:person});
  grant.resolve(true);await Promise.resolve();expect(open).not.toHaveBeenCalled();
  kind.resolve('org');expect(await result).toBe(true);expect(open).toHaveBeenCalledTimes(1);
  for(const type of ['person',null])expect(await verifiedStudioOwner(org,ask,async()=>type,async()=>true)).toBe(false);
  expect(await verifiedStudioOwner(org,ask,async()=>'org',async()=>{throw Error('revocation lookup failed')})).toBe(false);
  await expect(verifiedStudioOwner(org,ask,async()=>{throw Error('type unavailable')},async()=>true)).rejects.toThrow('type unavailable');
  expect(await verifiedStudioOwner(org,ask,async()=>'org',async()=>false)).toBe(false);
  for(const invalid of [{request:{args:{business:person}},asker:{presented:[{}]}},{request:{args:{business:org}},asker:{presented:[]}}]) {
    expect(await verifiedStudioOwner(org,invalid as never,readType,check)).toBe(false);
  }
  expect(readType).toHaveBeenCalledTimes(1);expect(check).toHaveBeenCalledTimes(1);
});
