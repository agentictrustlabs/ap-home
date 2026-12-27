// A FRIEND REQUEST IN THE PERSON'S OWN INBOX RECORD (spec 401 §10): `internal.friend.request` keeps who added them and the
// grant that did — one per sender, the newest — beside the envelopes, never as one; it needs no messaging wire. A
// whole-doc inbox write from the messaging library, which does not know the notices, does not drop them.
import { describe, it, expect } from 'vitest';
import { InteractionsDO, type InteractionsDeps, REQUIRED_SCOPES } from '../src/interactions-do.js';
import { buildCaveat, buildSessionDelegation, buildVaultRecordScopeCaveat, encodeTimestampTerms } from '@agenticprimitives/delegation';
import { privateKeyToAccount } from 'viem/accounts';
import type { Address, Hex } from 'viem';

const PERSON = '0x1111111111111111111111111111111111111111';
const RUTH = '0x2222222222222222222222222222222222222222';
const MARKER = 'test-internal-marker';
const DIGEST = `0x${'a'.repeat(64)}`;

import { emptyState } from 'ap-network';
import { PERSONAL_NETWORK_RECORD, APP_NETWORK_SCOPES } from '@ap-home/shared';
import { STATE_OP } from '../src/network-state.js';

import { withRealAudit, sqliteD1 } from './helpers/audit-store.js';
import { NETWORK_AUTH_OP } from '../src/network-enrollment.js';

const sessionKey = ('0x' + '12'.repeat(32)) as Hex;
const timeEnforcer = '0x5555555555555555555555555555555555555555';
const service = '0x4444444444444444444444444444444444444444';
const seconds = () => Math.floor(Date.now() / 1000);

function world(withNetwork=false, pilot=false, withSession=false) {
  const records = new Map<string, unknown>();
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const deps: InteractionsDeps = {
    async erc1271() { return true; },
    async vaultTool(_g, tool, args) {
      const a = args as { recordType?: string; data?: unknown };
      if (tool === 'set_vault_record') { records.set(String(a.recordType), structuredClone(a.data)); return ok({ ok: true }); }
      if (tool === 'get_vault_record') return ok({ ok: true, data: records.get(String(a.recordType)) ?? null });
      return ok({ ok: true, records: [] });
    },
  };
  const cav = buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: [...REQUIRED_SCOPES, ...(withNetwork ? APP_NETWORK_SCOPES : [])], ops: ['read', 'write'] }] as never);
  const grant = { delegator: PERSON, delegate: service, authority: `0x${'0'.repeat(64)}`, caveats: [cav], salt: '0', signature: `0x${'ab'.repeat(65)}` };
  const base={ RPC_URL: 'https://rpc.test', CHAIN_ID: '84532', MCP_URL: 'https://mcp.test', A2A_INTERNAL_MARKER: MARKER,
    ...(withSession ? { A2A_INTERACTIONS_SESSION_PRIVATE_KEY: sessionKey, TIMESTAMP_ENFORCER: timeEnforcer } : {}) };
  const state: { grant: typeof grant; sessionLeaf?: unknown } = {grant};
  if (withSession) grant.caveats.push(buildCaveat(timeEnforcer, encodeTimestampTerms(0,seconds()+86400)));
  const m = new Map<string, unknown>([['state', state]]);
  const obj = new InteractionsDO(
    { storage: { async get(k: string) { return m.get(k); }, async put(k: string, v: unknown) { m.set(k, v); }, async delete(k: string) { m.delete(k); } } } as never,
    (pilot ? withRealAudit({...base,ESTATE_ID:'faithnet',CHAIN_ID:'34348'},sqliteD1()) : base) as never,
    deps,
  );
  const op = async (name: string, body: Record<string, unknown>, internal = true) =>
    (await (await obj.fetch(new Request(`https://do/interactions/${PERSON}/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(internal ? { 'x-ap-internal': MARKER } : {}) }, body: JSON.stringify(body) }))).json()) as Record<string, unknown>;
  return { records, op, state };
}

describe('a friend notice', () => {
  it('lands in the inbox record beside the envelopes, one per sender', async () => {
    const w = world();
    w.records.set('inbox.data', { version: 1, envelopes: [{ id: 'm1' }] });
    expect((await w.op('internal.friend.request', { from: RUTH, grantDigest: DIGEST })).ok).toBe(true);
    expect((await w.op('internal.friend.request', { from: RUTH, grantDigest: DIGEST })).ok).toBe(true);
    const doc = w.records.get('inbox.data') as { envelopes: unknown[]; friendRequests: Array<{ from: string; grantDigest: string }> };
    expect(doc.envelopes).toEqual([{ id: 'm1' }]);
    expect(doc.friendRequests.map((n) => [n.from, n.grantDigest])).toEqual([[RUTH, DIGEST]]);
  });

  it('refuses a notice without a grant, from oneself, or from outside the Worker', async () => {
    const w = world();
    expect((await w.op('internal.friend.request', { from: RUTH })).ok).toBe(false);
    expect((await w.op('internal.friend.request', { from: PERSON, grantDigest: DIGEST })).ok).toBe(false);
    const outside = await w.op('internal.friend.request', { from: RUTH, grantDigest: DIGEST }, false);
    expect(outside.ok).not.toBe(true);
    expect(w.records.get('inbox.data')).toBeUndefined();
  });
});

describe('private network state',()=>{
  it('requires the internal marker, exact vault grant and owner record, then serializes concurrent commits',async()=>{
    expect(await world().op(STATE_OP,{op:'load'})).toMatchObject({ok:false,error:'network_storage_approval_required'});
    expect(await world().op(STATE_OP,{consentStatus:true})).toEqual({ok:true,enabled:false});
    const w=world(true);
    expect(await w.op(STATE_OP,{consentStatus:true})).toEqual({ok:true,enabled:true});
    expect((await w.op('status',{},false)).recordScopes).not.toContain(APP_NETWORK_SCOPES[0]);
    expect((await w.op(STATE_OP,{op:'load'},false)).ok).not.toBe(true);
    expect(await w.op(STATE_OP,{op:'load'})).toMatchObject({ok:true,snapshot:{revision:0,state:{owner:PERSON}}});
    const change={op:'commit',state:emptyState(PERSON),expected:0};
    expect((await w.op(STATE_OP,{...change,state:emptyState(RUTH)})).ok).not.toBe(true);
    const replies=await Promise.all([w.op(STATE_OP,change),w.op(STATE_OP,change)]);
    expect(replies.map(r=>r.conflict).sort()).toEqual([false,true]);
    expect(w.records.get(PERSONAL_NETWORK_RECORD)).toMatchObject({revision:1,state:{owner:PERSON}});
    expect((await w.op('internal.coordination.vaultRead',{recordType:PERSONAL_NETWORK_RECORD})).ok).not.toBe(true);
    expect((await w.op('internal.coordination.vaultQuery',{recordTypes:[PERSONAL_NETWORK_RECORD]})).ok).not.toBe(true);
  });
});

describe('private network enrollment',()=>{
  it('keeps the signed mandate but requires renewal when a bound personal session cannot read the vault',async()=>{
    const w=world(true,true,true);
    const signer = privateKeyToAccount(sessionKey).address;
    const leaf = (until: number, audience: Address = service, delegate: Address = signer) => {
      const {leaf} = buildSessionDelegation({
        delegator: PERSON, sessionKeyAddress: delegate, presentsTo: [audience], validUntil: until,
        enforcers: { timestamp: timeEnforcer, value: RUTH }, chainId: 34348, delegationManager: RUTH,
      });
      return { ...leaf, salt: leaf.salt.toString(), signature:'0xab' };
    };
    const read = () => w.op(STATE_OP,{enrollment:{kind:'read'}});
    await w.op(STATE_OP,{enrollment:{kind:'present',witness:{owner:PERSON,app:'saltexchange',expiresAt:Date.now()+60000}}});
    const challenge = (await w.op(STATE_OP,{enrollment:{kind:'challenge'}})).challenge as {digest:string};
    await w.op(NETWORK_AUTH_OP,{enrollment:{kind:'approve',digest:challenge.digest,signature:'0xab'}});
    const { keyId }=(await read()).active as {keyId:string};
    for (const session of [undefined,leaf(seconds()-1),leaf(seconds()+300,RUTH),leaf(seconds()+300,service,RUTH)]) {
      w.state.sessionLeaf = session;
      expect(await read()).toMatchObject({enabled:false,storageApproved:true,active:{keyId}});
      expect(await w.op(STATE_OP,{op:'load',keyId})).toMatchObject({ok:false,error:'network_storage_approval_required'});
    }
    w.state.sessionLeaf=leaf(seconds()+300);
    expect(await read()).toMatchObject({enabled:true,active:{keyId}});
    expect(await w.op(STATE_OP,{op:'load',keyId})).toMatchObject({ok:true,snapshot:{revision:0}});
    // An expired grant itself cannot count as an earlier standing consent.
    w.state.grant.caveats[1]=buildCaveat(timeEnforcer, encodeTimestampTerms(0,seconds()-1));
    expect(await read()).toMatchObject({enabled:false});
    expect(await read()).not.toHaveProperty('storageApproved');
    expect(await w.op(NETWORK_AUTH_OP,{enrollment:{kind:'remove'}})).toMatchObject({ok:true,enabled:false});
  });
  it('keeps the key in the owner object and requires an internal authority operation to activate or remove it',async()=>{
    const w=world(true,true);
    const present={enrollment:{kind:'present',witness:{owner:PERSON,app:'saltexchange',expiresAt:Date.now()+60000}}};
    expect((await world(true).op(STATE_OP,present)).ok).not.toBe(true);
    expect((await w.op(STATE_OP,present,false)).ok).not.toBe(true);
    expect((await w.op(STATE_OP,present)).ok).toBe(true);
    const reply=await w.op(STATE_OP,{enrollment:{kind:'challenge'}});
    const {digest} = reply.challenge as {digest:string};
    const approve={enrollment:{kind:'approve',digest,signature:'0xab'}};
    expect((await w.op(STATE_OP,approve)).ok).not.toBe(true);
    expect((await w.op(NETWORK_AUTH_OP,approve,false)).ok).not.toBe(true);
    expect((await w.op(NETWORK_AUTH_OP,approve)).ok).toBe(true);
    expect((await w.op(NETWORK_AUTH_OP,approve)).ok).not.toBe(true);
    const status=await w.op(STATE_OP,{enrollment:{kind:'read'}});
    expect(status).toMatchObject({ok:true,enabled:true,active:{owner:PERSON}});
    expect(status).not.toHaveProperty('key');
    expect(w.records.size).toBe(0);
    const {keyId}=status.active as {keyId:string};
    expect((await w.op(STATE_OP,{op:'load'})).ok).not.toBe(true);
    expect((await w.op(STATE_OP,{op:'load',keyId})).ok).toBe(true);
    const remove={enrollment:{kind:'remove'}};
    expect((await w.op(NETWORK_AUTH_OP,remove,false)).ok).not.toBe(true);
    expect((await w.op(NETWORK_AUTH_OP,remove)).ok).toBe(true);
    expect(await w.op(STATE_OP,{enrollment:{kind:'read'}})).toEqual({ok:true,enabled:true});
    expect((await w.op(STATE_OP,{op:'load',keyId})).ok).not.toBe(true);
  });
});
