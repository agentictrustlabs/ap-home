// THE LIBRARY'S RECORDS, SERVED FROM THE PRINCIPAL'S OBJECT. Every Library act read the catalog (and a document's record)
// from the vault — ~1 s a round trip, twice a save. Every write of them passes through this object's `writeDoc`, so the
// runtime's internal read is answered from what was last written or read here, for a minute. A failed write drops the
// entry; records outside the Library are always read from the vault.
import { describe, it, expect, vi } from 'vitest';
import * as custody from '../src/custody-oidc.js';
import * as authority from '../src/stands-for.js';
import { FEDERATED_HOME } from '../src/federated-credentials.js';
import app, { type Env } from '../src/index.js';
import { InteractionsDO, type InteractionsDeps, REQUIRED_SCOPES } from '../src/interactions-do.js';
import { buildVaultRecordScopeCaveat } from '@agenticprimitives/delegation';

const PERSON = '0x1111111111111111111111111111111111111111';
const MARKER = 'test-internal-marker';

function world(grantState = 'legacy', readResult?: unknown, batchResult?: unknown, estate = 'test-estate') {
  const records = new Map<string, unknown>();
  const reads: string[] = [];
  const batches: string[][] = [];
  const scopedOut = new Set<string>();
  const fail = { write: false };
  /** A record whose write waits here, so a test can see what does not wait for it. */
  const held = new Map<string, Promise<void>>();
  /** A record whose read waits here. */
  const readHeld = new Map<string, Promise<void>>();
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const deps: InteractionsDeps = {
    async erc1271() { return true; },
    async vaultTool(_g, tool, args) {
      const a = args as { recordType?: string; data?: unknown };
      if (tool === 'set_vault_record') {
        if (fail.write) return new Response(JSON.stringify({ error: 'vault refused' }), { status: 500 });
        await held.get(String(a.recordType));
        records.set(String(a.recordType), a.data);
        return ok({ ok: true });
      }
      if (tool === 'get_vault_record') { reads.push(String(a.recordType)); await readHeld.get(String(a.recordType)); if (readResult instanceof Response) return readResult.clone(); return ok(readResult ?? { ok: true, data: records.get(String(a.recordType)) ?? null }); }
      if (tool === 'get_vault_records') {
        const asked = (args as { recordTypes?: string[] }).recordTypes ?? [];
        batches.push(asked);
        if (batchResult instanceof Response) return batchResult.clone();
        // The vault's own rule: a record its scope check refuses is left out; one not written yet is null.
        return ok(batchResult ?? { ok: true, records: Object.fromEntries(asked.filter((r) => !scopedOut.has(r)).map((r) => [r, records.get(r) ?? null])) });
      }
      return ok({ ok: true, records: [] });
    },
  };
  const resources = grantState === 'stale' ? REQUIRED_SCOPES.slice(1) : [...REQUIRED_SCOPES];
  const groups = [{server:'demo-mcp', resources, ops:['read','write']}];
  if (grantState !== 'legacy') groups.push({server:grantState === 'other' ? 'wrong-server' : 'demo-mcp',
    resources:['vault:' + FEDERATED_HOME, 'vault:credential.membership:home', ...(grantState === 'email' ? ['vault:credential.estate-email:home', 'vault:credential.received:*'] : [])], ops:grantState === 'read' ? ['read'] : ['read','write']});
  const cav = buildVaultRecordScopeCaveat(groups as never);
  const grant = { delegator: PERSON, delegate: '0x4444444444444444444444444444444444444444', authority: `0x${'0'.repeat(64)}`, caveats: [{ enforcer: cav.enforcer, terms: cav.terms, args: '0x' }], salt: '0', signature: `0x${'ab'.repeat(65)}` };
  const m = new Map<string, unknown>([['state', grantState === 'absent' ? {} : {grant}]]);
  const obj = new InteractionsDO(
    { storage: { async get(k: string) { return m.get(k); }, async put(k: string, v: unknown) { m.set(k, v); }, async delete(k: string) { m.delete(k); } } } as never,
    { RPC_URL: 'https://rpc.test', CHAIN_ID: '84532', ESTATE_ID: estate, MCP_URL: 'https://mcp.test', A2A_INTERNAL_MARKER: MARKER } as never,
    deps,
  );
  const op = async (name: string, body: Record<string, unknown>) =>
    (await (await obj.fetch(new Request(`https://do/interactions/${PERSON}/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ap-internal': MARKER }, body: JSON.stringify(body) }))).json()) as Record<string, unknown>;
  return { records, reads, batches, scopedOut, fail, held, readHeld, op, obj };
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

  it('screens that open together share one read of the index', async () => {
    const w = world(); w.records.set('content.catalog', [{ id: 'a' }]);
    const all = await Promise.all([1, 2, 3, 4].map(() => w.op('internal.coordination.vaultRead', { recordType: 'content.catalog' })));
    for (const r of all) expect(r.data).toEqual([{ id: 'a' }]);
    expect(w.reads.filter((x) => x === 'content.catalog')).toHaveLength(1);
  });

  it('a read asked after a write never joins one begun before it', async () => {
    const w = world(); const name = 'content.artifact.art-1';
    w.records.set(name, { v: 'old' });
    let go!: () => void; w.readHeld.set(name, new Promise<void>((r) => { go = r; }));
    const early = w.op('internal.coordination.vaultRead', { recordType: name });
    await vi.waitFor(() => expect(w.reads).toContain(name));
    w.records.set(name, { v: 'other' });
    await w.op('internal.coordination.vaultWrite', { recordType: 'content.artifact.art-2', record: { v: 'new' } });
    const late = w.op('internal.coordination.vaultRead', { recordType: name });
    await vi.waitFor(() => expect(w.reads.filter((x) => x === name)).toHaveLength(2));
    go(); await early; await late;
  });

  it('never caches a record outside the Library', async () => {
    const w = world();
    w.records.set('conversation.recent', { turns: [] });
    await w.op('internal.coordination.vaultRead', { recordType: 'conversation.recent' });
    await w.op('internal.coordination.vaultRead', { recordType: 'conversation.recent' });
    expect(w.reads.filter((x) => x === 'conversation.recent')).toHaveLength(2);
  });
});

it('serializes competing holder revisions and keeps both private records out of general reads', async () => {
  const w = world('current');
  const recordType = 'credential.federated:home';
  const body = { recordType, federatedHome: true,
    record: { type: 'ap.home-federated-credentials.v1', subject: 'eip155:84532:' + PERSON, revision: 1 } };
  const write = () => w.op('internal.coordination.vaultWrite', body);
  const results = await Promise.all([write(), write()]);
  expect(results.filter(r => r.ok)).toHaveLength(1);
  expect(w.records.get(recordType)).toEqual(body.record);
  expect((await w.op('internal.coordination.vaultRead', {recordType,federatedHome:true})).data).toEqual(body.record);
  for (const entry of [{recordType}, { recordType: 'credential.federated:mailbox', federatedHome: true }]) {
    const result = await w.op('internal.coordination.vaultRead', entry);
    expect(result.ok).toBe(false);
    expect(result.data).toBeUndefined();
  }
});


it('keeps the estate membership record to its own ceremony, one revision at a time, for this person on this estate', async () => {
  const w = world('current');
  const recordType = 'credential.membership:home';
  const record = { type: 'ap.home-estate-membership.v1', subject: 'eip155:84532:' + PERSON, estate: 'test-estate', origin: 'https://home.example', revision: 0 };
  const write = (over: object = {}, flags: object = { estateMembership: true }) => w.op('internal.coordination.vaultWrite', { recordType, ...flags, record: { ...record, ...over } });
  expect((await w.op('internal.coordination.vaultRead', { recordType, estateMembership: true })).data).toBeNull();
  const results = await Promise.all([write(), write()]);
  expect(results.filter(r => r.ok)).toHaveLength(1);
  expect(w.records.get(recordType)).toEqual(record);
  expect((await write({ revision: 0 })).ok).toBe(false);
  expect((await write({ revision: 2 })).ok).toBe(false);
  expect((await write({ revision: 1, estate: 'another-estate' })).ok).toBe(false);
  expect((await write({ revision: 1, subject: 'eip155:84532:0x' + '9'.repeat(40) })).ok).toBe(false);
  expect((await write({ revision: 1, type: 'ap.home-federated-credentials.v1' })).ok).toBe(false);
  expect((await write({ revision: 1 })).ok).toBe(true);
  // No general read or write, no other ceremony's flag, no batch, and never both flags at once.
  for (const entry of [{ recordType }, { recordType, federatedHome: true }, { recordType, federatedHome: true, estateMembership: true },
    { recordTypes: [recordType], estateMembership: true }, { recordType: 'credential.federated:home', estateMembership: true }]) {
    const result = await w.op('internal.coordination.vaultRead', entry);
    expect(result.ok).toBe(false);
    expect(result.data).toBeUndefined();
  }
  expect((await write({ revision: 2 }, {})).ok).toBe(false);
  expect((await write({ revision: 2 }, { federatedHome: true })).ok).toBe(false);
  expect((w.records.get(recordType) as { revision: number }).revision).toBe(1);
});
it('keeps the two estate credentials side by side: a slow write of one does not hold the other, and one record still has one writer (spec 466)', async () => {
  const w = world('email');
  const common = { subject: 'eip155:84532:' + PERSON, estate: 'test-estate', origin: 'https://home.example', revision: 0 };
  const member = () => w.op('internal.coordination.vaultWrite', { recordType: 'credential.membership:home', estateMembership: true, record: { ...common, type: 'ap.home-estate-membership.v1' } });
  let release!: () => void;
  w.held.set('credential.membership:home', new Promise<void>((r) => { release = r; }));
  const slow = member(), again = member();
  expect((await w.op('internal.coordination.vaultWrite', { recordType: 'credential.estate-email:home', estateEmail: true, record: { ...common, type: 'ap.home-estate-email.v1' } })).ok).toBe(true);
  expect(w.records.has('credential.membership:home')).toBe(false);
  release();
  expect([await slow, await again].filter((r) => r.ok)).toHaveLength(1);
});
// The second row of the estate's credential type table (Ring 0 spec 465 D1): its own record, its own additive scope,
// its own ceremony flag. A grant issued before the row existed still serves the member record and nothing else.
it('keeps the estate email credential under its own record, scope and flag, apart from the membership record', async () => {
  const recordType = 'credential.estate-email:home';
  const record = { type: 'ap.home-estate-email.v1', subject: 'eip155:84532:' + PERSON, estate: 'test-estate', origin: 'https://home.example', revision: 0 };
  // A grant without the new scope: the email record asks for renewal, the member record is served as before.
  const before = world('current');
  expect(await before.op('internal.coordination.vaultRead', { recordType, estateEmail: true })).toMatchObject({ ok: false, recordType, needsEnable: true });
  expect((await before.op('internal.coordination.vaultWrite', { recordType, estateEmail: true, record })).ok).not.toBe(true);
  expect(before.records.has(recordType)).toBe(false);
  expect((await before.op('internal.coordination.vaultRead', { recordType: 'credential.membership:home', estateMembership: true })).data).toBeNull();

  const w = world('email');
  const write = (over: object = {}, flags: object = { estateEmail: true }) => w.op('internal.coordination.vaultWrite', { recordType, ...flags, record: { ...record, ...over } });
  expect((await w.op('internal.coordination.vaultRead', { recordType, estateEmail: true })).data).toBeNull();
  const results = await Promise.all([write(), write()]);
  expect(results.filter(r => r.ok)).toHaveLength(1);
  expect(w.records.get(recordType)).toEqual(record);
  expect((await write({ revision: 0 })).ok).toBe(false);
  expect((await write({ revision: 2 })).ok).toBe(false);
  expect((await write({ revision: 1, estate: 'another-estate' })).ok).toBe(false);
  expect((await write({ revision: 1, subject: 'eip155:84532:0x' + '9'.repeat(40) })).ok).toBe(false);
  // The other row's record type, the other row's flag, both flags, no flag, a batch: refused.
  expect((await write({ revision: 1, type: 'ap.home-estate-membership.v1' })).ok).toBe(false);
  expect((await write({ revision: 1 }, { estateMembership: true })).ok).toBe(false);
  expect((await write({ revision: 1 }, { estateMembership: true, estateEmail: true })).ok).toBe(false);
  expect((await write({ revision: 1 }, {})).ok).toBe(false);
  for (const entry of [{ recordType }, { recordType, estateMembership: true }, { recordType, estateMembership: true, estateEmail: true },
    { recordTypes: [recordType], estateEmail: true }, { recordType: 'credential.membership:home', estateEmail: true }]) {
    const result = await w.op('internal.coordination.vaultRead', entry);
    expect(result.ok).toBe(false);
    expect(result.data).toBeUndefined();
  }
  expect((await write({ revision: 1 })).ok).toBe(true);
  expect((w.records.get(recordType) as { revision: number }).revision).toBe(1);
  // The two records are separate: writing one never wrote the other.
  expect(w.records.has('credential.membership:home')).toBe(false);
});
// Ring 0 spec 466 §11.4 V4: the Credentials page reads every row of the estate's table; that is one vault call.
describe("the estate's credential records in one vault read", () => {
  const MEMBER = 'credential.membership:home', EMAIL = 'credential.estate-email:home';
  const read = (w: ReturnType<typeof world>, body: Record<string, unknown> = { estateCredentials: true }) => w.op('internal.coordination.vaultRead', body);
  it('returns each row its own record from one call; the caller names no record', async () => {
    const w = world('email');
    const member = { type: 'ap.home-estate-membership.v1', revision: 0 };
    w.records.set(MEMBER, member);
    expect(await read(w)).toEqual({ ok: true, estateCredentials: true, records: { [MEMBER]: { ok: true, data: member }, [EMAIL]: { ok: true, data: null } } });
    expect(w.batches).toEqual([[MEMBER, EMAIL]]);
    expect(w.reads).toEqual([]);
  });
  it('reads the name record too, in the same call, only on an estate that attests its registry\'s names', async () => {
    const w = world('email', undefined, undefined, 'faithnet');
    const NAME = 'credential.received:estate-name';
    expect((await read(w)).records).toEqual({ [MEMBER]: { ok: true, data: null }, [EMAIL]: { ok: true, data: null }, [NAME]: { ok: true, data: null } });
    expect(w.batches).toEqual([[MEMBER, EMAIL, NAME]]);
  });
  it('a row the grant does not carry asks for renewal and is not sent to the vault; the other row is still served', async () => {
    const w = world('current');   // carries the member record only
    expect(await read(w)).toEqual({ ok: true, estateCredentials: true, records: { [MEMBER]: { ok: true, data: null }, [EMAIL]: { ok: false, needsEnable: true } } });
    expect(w.batches).toEqual([[MEMBER]]);
    // A record the vault's own scope check leaves out is renewal too, never "nothing held".
    const v = world('email');
    v.scopedOut.add(EMAIL);
    expect((await read(v)).records).toEqual({ [MEMBER]: { ok: true, data: null }, [EMAIL]: { ok: false, needsEnable: true } });
  });
  it('with no grant, a stale one, or one that carries neither row, nothing is read', async () => {
    for (const state of ['absent', 'stale']) {
      const w = world(state);
      expect(await read(w)).toMatchObject({ ok: false, recordType: MEMBER, needsEnable: true });
      expect(w.batches).toEqual([]);
    }
    const legacy = world('legacy');
    expect(await read(legacy)).toEqual({ ok: true, estateCredentials: true, records: { [MEMBER]: { ok: false, needsEnable: true }, [EMAIL]: { ok: false, needsEnable: true } } });
    expect(legacy.batches).toEqual([]);
  });
  it('is not a way to name records: any record, list or other ceremony flag beside it is refused', async () => {
    const w = world('email');
    for (const body of [{ estateCredentials: true, recordType: MEMBER }, { estateCredentials: true, recordTypes: [MEMBER] },
      { estateCredentials: true, recordTypes: ['inbox.data'] }, { estateCredentials: true, estateMembership: true },
      { estateCredentials: true, federatedHome: true }, { estateCredentials: 'yes' }, { estateCredentials: false }]) {
      const out = await read(w, body);
      expect(out.ok).not.toBe(true);
      expect(out.records).toBeUndefined();
    }
    expect(w.batches).toEqual([]);
    // And a write is never this shape.
    expect((await w.op('internal.coordination.vaultWrite', { estateCredentials: true, record: {} })).ok).not.toBe(true);
  });
  it('a vault that refuses the key, or answers anything but a list of records, serves no row', async () => {
    const key = world('email', undefined, { ok: false, error: 'vault_key_unauthorized' });
    expect(await read(key)).toMatchObject({ ok: false, recordType: MEMBER, vaultKeyRequired: true });
    const scope = world('email', undefined, { ok: false, error: 'record_scope_denied' });
    expect(await read(scope)).toMatchObject({ ok: false, recordType: MEMBER, needsEnable: true });
    const odd = world('email', undefined, { ok: true });
    const out = await read(odd);
    expect(out).toEqual({ ok: false, recordType: MEMBER });
    const down = world('email', undefined, new Response('{"error":"internal error"}', { status: 500 }));
    expect(await read(down)).toEqual({ ok: false, recordType: MEMBER });
  });
});
it('asks for the grant to be renewed when it does not cover the membership record', async () => {
  const w = world('legacy');
  const out = await w.op('internal.coordination.vaultRead', { recordType: 'credential.membership:home', estateMembership: true });
  expect(out).toMatchObject({ ok: false, recordType: 'credential.membership:home', needsEnable: true });
});


it('reports an actionable grant gap and distinguishes unavailable services on a signed-in status request', async () => {
  const origin = 'https://home.example', target = 'https://runtime.example';
  const prior = process.env.CSRF_SECRET;
  const verify = vi.spyOn(custody,'verifyHomeSession').mockResolvedValue({ok:true,sa:PERSON,caip:'eip155:84532:'+PERSON,
    principal:{kind:'siwe-eoa',id:PERSON,role:'custody-grade'}});
  const custodies = vi.spyOn(authority,'credentialCustodies').mockResolvedValue(true);
  const home = vi.fn(async (request: Request) => {
    // Service-bound requests lack the original browser headers. Reconstruct
    // the issuer from the private hop as OpenNext does on Cloudflare.
    const h = request.headers;
    if (h.get('x-forwarded-proto') + '://' + h.get('host') !== origin || h.get('x-forwarded-host') !== h.get('host'))
      return new Response(null,{status:403});
    return new Response(null,{status:204,headers:{'x-ap-session-exp':String(Math.floor(Date.now()/1000)+60)}});
  });
  const mailbox = vi.fn(async () => Response.json({ok:true,ready:false}));
  const refs = {request:crypto.randomUUID(),holder:crypto.randomUUID(),mailboxVersion:crypto.randomUUID()};
  const prepare = vi.fn(async () => new Response(null,{status:204}));
  const issue = vi.fn(async () => Response.json({state:'accepted',challenge:crypto.randomUUID()}));
  const status = async (w:ReturnType<typeof world>, code:number, command:object = {action:'status'}, namesOnly = false) => {
    const site = {
      CHAIN_ID:'84532', ESTATE_ID:'test-estate', ALLOWED_ORIGINS:origin, CSRF_SECRET:'ab'.repeat(32),
      A2A_INTERNAL_MARKER:MARKER, FEDERATED_HOME_ORIGIN:origin,
      FEDERATED_CREDENTIALS_PROFILE:JSON.stringify({audience:'0x'+'8'.repeat(40),
        profiles:{EmailVerified:{account:'eip155:321:0x'+'7'.repeat(40)}}}),
      FEDERATED_HOLDER:{fetch:async (req:Request) => Response.json(req.url.endsWith('/open') ? refs : {proof:'holder-proof'})},
      FEDERATED_ISSUERS:{fetch:(request:Request)=>request.url==='https://issuers.internal/prepare-email'?prepare():issue()}, FEDERATED_TRUST:{}, FEDERATED_RECEIPTS:{},
      HOLDER_HOME_AUTH:{fetch:home},
      INTERACTIONS:{idFromName:(id:string)=>id,get:()=>({fetch:(req:Request)=>
        req.url.endsWith('/internal.holder.mailbox') ? mailbox() : w.obj.fetch(req)})},
    } as unknown as Env;
    if (namesOnly) {
      site.FEDERATED_CREDENTIALS_PROFILE = JSON.stringify({audience:'0x'+'8'.repeat(40),
        profiles:{NameRegistered:{account:'eip155:321:0x'+'7'.repeat(40)}}});
      site.FEDERATED_NAME_HOLDER = site.FEDERATED_HOLDER;
      site.FEDERATED_NAME_ISSUERS = site.FEDERATED_ISSUERS;
      delete site.FEDERATED_HOLDER;
      delete site.FEDERATED_ISSUERS;
      delete site.FEDERATED_RECEIPTS;
    }
    const csrf = await app.fetch(new Request(target+'/auth/csrf',{headers:{origin}}),site);
    const {token}=await csrf.json() as {token:string};
    const cookie=csrf.headers.get('set-cookie')!.split(';')[0]!;
    const res=await app.fetch(new Request(target+'/session/federated-credentials',{
      method:'POST', headers:{origin,cookie,'x-csrf-token':token,authorization:'Bearer fixture','content-type':'application/json',
        'x-forwarded-host':'untrusted.example','x-forwarded-proto':'http'},
      body:JSON.stringify(command),
    }),site);
    expect(res.status).toBe(code);
    expect(res.headers.get('cache-control')).toContain('no-store');
    return res.json();
  };
  try {
    for (const state of ['absent','stale','legacy','other','read']) {
      const w=world(state);
      expect(await status(w,409)).toEqual({error:'credential_vault_grant_required'});
      expect(await w.op('internal.coordination.vaultWrite',{federatedHome:true,recordType:FEDERATED_HOME}))
        .toMatchObject({ok:false,needsEnable:true});
      expect(w.reads).toEqual([]);
    }
    expect(await status(world('current',{ok:false,error:'record_scope_denied'}),409))
      .toEqual({error:'credential_vault_grant_required'});
    const leaf = Response.json({ok:false,error:'session_leaf_required',detail:'private'},{status:409});
    expect(await status(world('current',leaf),409)).toEqual({error:'credential_vault_grant_required'});
    expect(await status(world('current',{ok:false,error:'vault_key_unauthorized'}),409))
      .toEqual({error:'credential_vault_key_required'});
    for (const broken of [{ok:true},{}, {ok:false,error:'private service auth failed'},
      {ok:false,error:'vault_key_unauthorized extra detail'}])
      expect(await status(world('current',broken),503)).toEqual({error:'credential_vault_unavailable'});
    home.mockResolvedValueOnce(new Response('private refusal',{status:401}));
    expect(await status(world('current'),503)).toEqual({error:'holder_session_unavailable'});
    expect(mailbox).not.toHaveBeenCalled();
    // A Home that uses Commons only for names never requests federated mailbox access.
    const nameStatus = await status(world('current'),200,{action:'status'},true);
    expect(nameStatus).toMatchObject({name:'none',nameEnrolment:true});
    expect(nameStatus).not.toHaveProperty('mailboxGrantRequired');
    expect(mailbox).not.toHaveBeenCalled();
    expect(await status(world('current'),400,{action:'grant-mailbox',wire:{}},true)).toEqual({error:'invalid_action'});
    mailbox.mockResolvedValueOnce(Response.json({ok:false,error:'private mailbox failure'},{status:403}));
    expect(await status(world('current'),503)).toEqual({error:'holder_mailbox_unavailable'});
    expect(await status(world('current'),200)).toMatchObject({email:'none',mailboxGrantRequired:true});
    // Only the two consent calls are available. A trailing readiness check
    // would falsely report failure after the challenge is already saved.
    const current = world('current');
    const send = {action:'send', email:'synthetic@example.invalid'};
    mailbox.mockImplementation(async () => Response.json({ok:false},{status:403}));
    expect(await status(current,503,send)).toEqual({error:'holder_mailbox_unavailable'});
    expect(prepare).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
    mailbox.mockClear();
    for (const reference of ['open','proof']) mailbox.mockResolvedValueOnce(Response.json({ok:true,reference}));
    expect(await status(current,200,send)).toMatchObject({connection:'code'});
    expect(mailbox).toHaveBeenCalledTimes(2);
    expect(current.records.has(FEDERATED_HOME)).toBe(true);
    expect(await status(current,503)).toEqual({error:'holder_mailbox_unavailable'});
    expect(await status(current,503,{action:'resend'})).toEqual({error:'holder_mailbox_unavailable'});
    expect(prepare).toHaveBeenCalledOnce();
    expect(issue).toHaveBeenCalledOnce();
    custodies.mockResolvedValueOnce(false);
    expect(await status(world('legacy'),403)).toEqual({error:'custody_required'});
  } finally {
    verify.mockRestore(); custodies.mockRestore();
    if (prior===undefined) delete process.env.CSRF_SECRET;
    else process.env.CSRF_SECRET=prior;
  }
});

it('saves the next revision without reading back its own last save, and reads again after a failed or foreign write (spec 466 L20)', async () => {
  for (const [recordType, flag, type, first] of [
    ['credential.federated:home', 'federatedHome', 'ap.home-federated-credentials.v1', 1],
    ['credential.membership:home', 'estateMembership', 'ap.home-estate-membership.v1', 0]] as const) {
    const w = world('current');
    const read = () => w.reads.filter((r) => r === recordType).length;
    const save = (revision: number) => w.op('internal.coordination.vaultWrite', { recordType, [flag]: true,
      record: { type, subject: 'eip155:84532:' + PERSON, estate: 'test-estate', origin: 'https://home.example', revision } });
    expect((await save(first)).ok).toBe(true);
    expect(read()).toBe(1);
    expect((await save(first + 1)).ok).toBe(true);
    expect((await save(first + 1)).ok).toBe(false); // an older or repeated revision is still refused
    expect((await save(first + 3)).ok).toBe(false);
    expect(read()).toBe(1);
    // A write whose outcome is unknown: the next save asks the vault what it holds.
    w.fail.write = true;
    expect((await save(first + 2)).ok).toBe(false);
    w.fail.write = false;
    expect((await save(first + 2)).ok).toBe(true);
    expect(read()).toBe(2);
    // After a minute the vault is asked again, so a record changed elsewhere is not overwritten.
    vi.useFakeTimers({ now: Date.now() + 60_001, toFake: ['Date'] });
    w.records.set(recordType, { ...(w.records.get(recordType) as object), revision: first + 7 });
    expect((await save(first + 3)).ok).toBe(false);
    expect((await save(first + 8)).ok).toBe(true);
    vi.useRealTimers();
  }
});

// Account-only Email Verified: its own record beside the two above, under a scope the Home's present grant carries.
it('keeps the account-only email credential under its own record and flag, and never touches the web-issued one', async () => {
  const recordType = 'credential.received:account-email', web = 'credential.estate-email:home';
  const record = { type: 'ap.home-account-email.v1', subject: 'did:pkh:eip155:84532:' + PERSON, revision: 1, credential: { a: 1 }, anchorSalt: '0x' + 'a'.repeat(64), agreement: { b: 1 } };
  const older = world('current');
  expect(await older.op('internal.coordination.vaultRead', { recordType, accountEmail: true })).toMatchObject({ ok: false, recordType, needsEnable: true });
  expect((await older.op('internal.coordination.vaultWrite', { recordType, accountEmail: true, record })).ok).not.toBe(true);
  expect(older.records.size).toBe(0);
  const w = world('email');
  const write = (over: object = {}, flags: object = { accountEmail: true }) => w.op('internal.coordination.vaultWrite', { recordType, ...flags, record: { ...record, ...over } });
  await w.op('internal.coordination.vaultWrite', { recordType: web, estateEmail: true, record: { type: 'ap.home-estate-email.v1', subject: 'eip155:84532:' + PERSON, estate: 'test-estate', origin: 'https://home.example', revision: 0 } });
  const kept = structuredClone(w.records.get(web));
  expect((await w.op('internal.coordination.vaultRead', { recordType, accountEmail: true })).data).toBeNull();
  expect((await Promise.all([write(), write()])).filter((r) => r.ok)).toHaveLength(1);
  expect((await w.op('internal.coordination.vaultRead', { recordType, accountEmail: true })).data).toEqual(record);
  for (const refused of [write({ revision: 1 }), write({ revision: 3 }), write({ revision: 2, subject: 'did:pkh:eip155:84532:0x' + '9'.repeat(40) }), write({ revision: 2, type: 'ap.credential-received.v1' }), write({ revision: 2, extra: 1 }),
    write({ revision: 2 }, {}), write({ revision: 2 }, { estateEmail: true }), w.op('internal.coordination.vaultRead', { recordType }), w.op('internal.coordination.vaultRead', { recordType, estateEmail: true }), w.op('internal.coordination.vaultRead', { recordTypes: [recordType], accountEmail: true })])
    expect((await refused).ok).not.toBe(true);
  expect(w.records.get(recordType)).toEqual(record);
  expect(w.records.get(web)).toEqual(kept);
});
