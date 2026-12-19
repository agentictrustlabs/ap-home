// Review B1 (2026-12-04) — a message is never shown as sent that was not delivered. The recipient's A2A door records the
// admission in its REQUIRED audit store before `messaging.deliver` runs (B6); when that store refuses, the recipient
// FAILS the task. Before the fix the sender read only the task id, wrote its own copy with a `sent` event and answered
// ok — the message was lost silently. Now `deliverOutbound` throws on a failed/rejected/canceled task and
// `messaging.send` answers 503 (retryable), writing nothing.
//
// REAL: the sender's `InteractionsDO` (`messaging.send`, its session verification and wire check), `deliverOutbound`,
// the recipient's `auditedIngress` over a real store (`AuditChainDO` + writer over SQLite) and the a2a package's own
// 1.0 task projection (`delegatedTaskAsV1`). Stand-ins: the vault (a map), the A2A_TASKS namespace (it hands the
// SendMessage to the wrapped recipient handler and answers with the projected task), the chain (erc1271/revocation).
import { fixturePasskey, installPasskeyRpc } from './stubs/passkey-custody.js';
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { InteractionsDO, type InteractionsDeps, REQUIRED_SCOPES } from '../src/interactions-do.js';
import { buildVaultRecordScopeCaveat, encodeAllowedTargetsTerms } from '@agenticprimitives/delegation';
import { delegatedTaskAsV1 } from '@agenticprimitives/a2a/standard';
import type { SkillHandler } from '@agenticprimitives/a2a';
import { auditedIngress } from '../src/audit-classes.js';
import { chainedAuditSinkFor } from '../src/audit-chain.js';
import { realChainEnv } from './helpers/audit-store.js';

const ALICE = '0x2222222222222222222222222222222222222222';
const BOB = '0x3333333333333333333333333333333333333333';
const SVC = '0x4444444444444444444444444444444444444444';
const ATE = '0x' + '7'.repeat(40);
const ISS = 'https://home.example.test'; const KID = 'k1'; const CHAIN = 84532;
const SESSION_PK = `0x${'59'.repeat(32)}` as const;
const SESSION_KEY = privateKeyToAccount(SESSION_PK).address.toLowerCase();
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
let signer: CryptoKey; let jwks: unknown; let restore: () => void;
// The runtime caches its interactions signer per isolate. Its required signing audit
// must remain available independently of each recipient's admission audit.
let sender: Awaited<ReturnType<typeof realChainEnv>>;
beforeAll(async () => {
  sender = await realChainEnv();
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: KID, alg: 'ES256', use: 'sig' }] }; signer = kp.privateKey;
});
afterAll(() => sender.d.sqlite.close());
beforeEach(() => {
  const o = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(jwks), { headers: { 'content-type': 'application/json' } })) as typeof fetch;
  installPasskeyRpc(CHAIN, [ALICE]);
  restore = () => { globalThis.fetch = o; };
});
afterEach(() => restore());
async function session(sub: string) {
  const now = Math.floor(Date.now() / 1000); const enc = new TextEncoder();
  const p = { iss: ISS, aud: 'demo-sso', sub: `eip155:${CHAIN}:${sub}`, iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { kind: 'passkey', id: fixturePasskey(sub), assurance: 'onchain-confirmed', role: 'custody-grade' } };
  const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'agent-session+jwt' })))}.${b64url(enc.encode(JSON.stringify(p)))}`;
  return `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(si))))}`;
}
const scope = buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: [...REQUIRED_SCOPES], ops: ['read', 'write'] }] as never);
const grant = { delegator: ALICE, delegate: SVC, authority: `0x${'0'.repeat(64)}`, caveats: [{ enforcer: scope.enforcer, terms: scope.terms, args: '0x' }], salt: '7', signature: `0x${'ab'.repeat(65)}` };
const transport = { delegator: ALICE, delegate: ALICE, authority: `0x${'0'.repeat(64)}`, caveats: [{ enforcer: ATE, terms: encodeAllowedTargetsTerms([BOB as `0x${string}`]), args: '0x' }], salt: '8', signature: `0x${'cd'.repeat(65)}` };
const wire = { delegator: ALICE, delegate: SESSION_KEY, authority: `0x${'0'.repeat(64)}`, caveats: [], salt: '9', signature: `0x${'ef'.repeat(65)}` };

async function world(recipientStoreDown: boolean, opts: { queued?: boolean; noStatus?: boolean; noSenderCopy?: boolean } = {}) {
  const store = new Map<string, unknown>();
  store.set('state', { grant, deliveryGrant: opts.noSenderCopy ? undefined : { ...grant, salt: '10' } });
  store.set('messaging.wire', { wire, transport, hash: '0x1', transportHash: '0x2', sessionKey: SESSION_KEY });
  const vault = new Map<string, unknown>();
  const deps: InteractionsDeps = {
    async erc1271() { return true; }, async isRevoked() { return false; }, async isCustodian() { return false; },
    async vaultTool(_g, toolName, args) {
      const a = args as { recordType?: string; resource?: string; data?: unknown };
      const key = String(a.recordType ?? a.resource ?? '');
      if (String(toolName).startsWith('set')) { vault.set(key, a.data); return new Response(JSON.stringify({ ok: true })); }
      return new Response(JSON.stringify({ ok: true, data: vault.get(key) ?? null }));
    },
  };
  // The RECIPIENT: its A2A door, with the required store (real) up or down.
  const recipient = await realChainEnv(); recipient.d.down = recipientStoreDown;
  const delivered: unknown[] = [];
  const deliver: SkillHandler = { skill: 'messaging.deliver', handle: async (ctx) => { delivered.push(ctx.input); return { state: 'completed' }; } } as SkillHandler;
  const [door] = auditedIngress([deliver], { sink: () => chainedAuditSinkFor(recipient.env), agentSA: BOB, chainId: CHAIN, delegationManager: `0x${'3'.repeat(40)}` as never, log: () => {} });
  const calls: string[] = [];
  let input: unknown;
  const A2A_TASKS = {
    idFromName: (n: string) => n,
    get: () => ({ fetch: async (req: Request) => {
      type Rpc = { id: unknown; method: string; params: { id?: string; message: { parts: Array<{ data?: unknown }> } } };
      const request = await req.json() as Rpc | { rpc: Rpc; principal: { agent: string } };
      const rpc = 'rpc' in request ? request.rpc : request;
      const taskId = `0x${'11'.repeat(32)}`;
      calls.push(rpc.method);
      if (rpc.method === 'SendMessage') {
        input = rpc.params.message.parts[0]?.data;
        if (opts.queued) return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { task: { id: taskId, status: { state: 'TASK_STATE_SUBMITTED' } } } });
      } else {
        if (!('rpc' in request) || request.principal.agent !== ALICE || rpc.method !== 'GetTask' ||
            rpc.params.id !== taskId || new URL(req.url).searchParams.get('agent') !== BOB) throw new Error('Wrong caller or task');
        if (opts.noStatus) return Response.json({ jsonrpc: '2.0', id: rpc.id, error: { code: -32001, message: 'private error' } });
      }
      const res = await door!.handle({ taskId, principal: ALICE, sender: ALICE, input, delegation: transport } as never);
      const task = delegatedTaskAsV1({ task: { taskId, state: res.state, assignee: BOB }, ...(res.error ? { error: res.error } : {}), skill: 'messaging.deliver', principal: ALICE, sender: ALICE } as never);
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: rpc.method === 'GetTask' ? task : { task } });
    } }),
  };
  const dobj = new InteractionsDO(
    { id: { name: ALICE }, storage: { async get(k: string) { return store.get(k); }, async put(k: string, v: unknown) { store.set(k, v); }, async delete(k: string) { store.delete(k); }, async list() { return new Map(); } }, waitUntil() {} } as unknown as DurableObjectState,
    { ...sender.env, RPC_URL: 'https://rpc.example.test', CHAIN_ID: String(CHAIN), DELEGATION_MANAGER: '0x' + '3'.repeat(40), INTERACTIONS_SERVICE_SA: SVC, BROKER_ISS: ISS, BROKER_JWKS_URL: `${ISS}/jwks`, DEMO_SSO_AUD: 'demo-sso', ALLOWED_TARGETS_ENFORCER: ATE, A2A_INTERACTIONS_SESSION_PRIVATE_KEY: SESSION_PK, A2A_TASKS } as unknown as ConstructorParameters<typeof InteractionsDO>[1], deps,
  );
  const send = async () => dobj.fetch(new Request(`https://do.test/interactions/${ALICE}/messaging.send`, { method: 'POST', body: JSON.stringify({ session: await session(ALICE), recipient: BOB, bodyText: 'hello bob' }) }));
  const sentEvents = () => JSON.stringify([...vault.values()]).match(/"eventType":"sent"/g)?.length ?? 0;
  return { send, delivered, sentEvents, recipient, calls };
}

describe('review B1 — a message is never shown as sent that was not delivered', () => {
  it('withholds delivery before transport if the sender cannot record the signature', async () => {
    const w = await world(false);
    sender.d.failInserts = true;
    try {
      const r = await w.send();
      expect(r.status).toBe(409);
      expect((await r.json() as { error: string }).error).toContain('signing audit failed, signature withheld');
      expect(w.calls).toEqual([]);
      expect(w.recipient.actions()).toEqual([]);
      expect(w.delivered).toEqual([]);
      expect(w.sentEvents()).toBe(0);
    } finally {
      sender.d.failInserts = false;
    }
  });

  it('confirms the queued task as the original sender before recording one sent event', async () => {
    const w = await world(false, { queued: true });
    const r = await w.send();
    expect(w.calls).toEqual(['SendMessage', 'GetTask']);
    expect(r.status).toBe(200);
    expect(w.delivered).toHaveLength(1);
    expect(w.sentEvents()).toBe(1);
  });

  it('a later audit refusal leaves no sender copy', async () => {
    const w = await world(true, { queued: true });
    const r = await w.send();
    expect(w.calls).toEqual(['SendMessage', 'GetTask']);
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ code: 'recipient-audit-unrecorded', retryable: true });
    expect(w.sentEvents()).toBe(0);
  });

  it('a status read failure says unconfirmed without leaking the error or submitting again', async () => {
    const w = await world(false, { queued: true, noStatus: true });
    const r = await w.send();
    expect(w.calls).toEqual(['SendMessage', 'GetTask']);
    expect(r.status).toBe(409);
    const body = await r.json();
    expect(body).toMatchObject({ code: 'delivery_unconfirmed' });
    expect(JSON.stringify(body)).not.toContain('private error');
    expect(w.sentEvents()).toBe(0);
  });

  it('distinguishes successful delivery from a missing grant for the sender copy', async () => {
    const w = await world(false, { noSenderCopy: true });
    const r = await w.send();
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ code: 'sender_copy_unrecorded', delivered: true });
    expect(w.delivered).toHaveLength(1);
    expect(w.sentEvents()).toBe(0);
  });

  it('recipient store healthy: delivered once, the sender records it as sent and answers ok', async () => {
    const w = await world(false);
    const before = sender.actions().length;
    const r = await w.send();
    const body = (await r.json()) as { ok?: boolean; error?: string };
    expect(r.status, JSON.stringify(body)).toBe(200);
    expect(body.ok).toBe(true);
    expect(sender.actions().slice(before)).toContain('key-custody.sign');
    expect(w.delivered).toHaveLength(1);
    expect(w.sentEvents()).toBe(1);
    expect(w.recipient.actions()).toEqual(['a2a.ingress.begin', 'a2a.ingress.done']);
  });

  it('NEGATIVE TWIN — recipient store down: nothing delivered, the sender answers 503 retryable and records NO sent event', async () => {
    const w = await world(true);
    const r = await w.send();
    const body = (await r.json()) as { ok?: boolean; code?: string; retryable?: boolean; error?: string };
    expect(r.status, JSON.stringify(body)).toBe(503);
    expect(body.ok).not.toBe(true);
    expect(body.code).toBe('recipient-audit-unrecorded');
    expect(body.retryable).toBe(true);
    expect(w.delivered).toHaveLength(0);
    expect(w.sentEvents()).toBe(0);
  });
});
