// spec 450 M13 — the A2A task door records the authority observation every act rested on, and refuses when it cannot
// observe. Drives the REAL door: `A2aTaskDO` over the package's runtime and task store, the REAL observation cache
// (`estateAuthority` → chain-state's act reads) over a stand-in chain client, the real a2a gate, the real required audit
// store. A delegated `echo` task is sent over the folded wire (SendMessage), dispatched by the alarm, and read back.
import { describe, it, expect } from 'vitest';
import { keccak256, toBytes, toHex, type Address, type Hex } from 'viem';
import { buildCaveat, encodeAllowedMethodsTerms, encodeAllowedTargetsTerms, encodeTimestampTerms, hashDelegation, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';
import { hashA2aMessage, skillSelector } from '@agenticprimitives/a2a';
import { delegatedInputPart, withDelegatedTask } from '@agenticprimitives/a2a/standard';
import { A2aTaskDO, DISPATCH_UNOBSERVED } from '../src/a2a-task-do.js';
import { DOOR_OBSERVATIONS_METADATA, collectingObservations, dispatchRevocationRead, doorPosture, observedDoorChecks, withDoorObservations } from '../src/a2a-door-observations.js';
import { failClosedActReads } from '@ap-home/shared/authority-observations';
import { observedActReads, type ChainAnswers } from './helpers/observed-chain.js';
import { realChainEnv } from './helpers/audit-store.js';

const CHAIN = 84532;
const AGENT = '0x5b97ac10e98f824735d8bdddedb3d6ce064004f5' as Address;
const DM = '0x00000000000000000000000000000000000000d1' as Address;
const E = { timestamp: '0x' + '03'.repeat(20), targets: '0x' + '11'.repeat(20), methods: '0x' + '1b'.repeat(20) } as const;

function memory() {
  const map = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    map,
    async get(k: string) { return structuredClone(map.get(k)); },
    async put(k: string, v: unknown) { map.set(k, structuredClone(v)); },
    async delete(k: string) { return map.delete(k); },
    async list(o?: { prefix?: string }) { return new Map([...map].filter(([k]) => k.startsWith(o?.prefix ?? ''))); },
    async getAlarm() { return alarm; },
    async setAlarm(t: number) { alarm = t; },
    async deleteAlarm() { alarm = null; },
  };
}

async function harness(chain: ChainAnswers) {
  const audit = await realChainEnv();
  const env = { ...audit.env, CHAIN_ID: String(CHAIN), RPC_URL: 'https://test.invalid', DELEGATION_MANAGER: DM, TIMESTAMP_ENFORCER: E.timestamp, ALLOWED_TARGETS_ENFORCER: E.targets, ALLOWED_METHODS_ENFORCER: E.methods };
  const storage = memory();
  const reads = observedActReads(chain, { CHAIN_ID: String(CHAIN), DELEGATION_MANAGER: DM });
  const task = new A2aTaskDO({ storage, waitUntil() {} } as never, env as never, { authorityReads: reads });
  return { task, storage, audit };
}

/** The steward's own grant to herself at her own agent, for `echo`; her message envelope, signed (the stand-in chain
 *  answers the signature reads). */
function echoMessage() {
  const now = Math.floor(Date.now() / 1000);
  const grant: Delegation = {
    delegator: AGENT, delegate: AGENT, authority: ROOT_AUTHORITY, salt: BigInt(toHex(crypto.getRandomValues(new Uint8Array(8)))), signature: ('0x' + 'ab'.repeat(65)) as Hex,
    caveats: [
      buildCaveat(E.timestamp as Address, encodeTimestampTerms(0, now + 3600)),
      buildCaveat(E.targets as Address, encodeAllowedTargetsTerms([AGENT])),
      buildCaveat(E.methods as Address, encodeAllowedMethodsTerms([skillSelector('echo')])),
    ],
  };
  const input = { said: 'AIMS M13 door' };
  const bodyHash = keccak256(toBytes(JSON.stringify(input)));
  const messageId = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const env = { messageId, sender: AGENT, skill: 'echo', bodyHash, createdAt: now, recipient: AGENT, chainId: CHAIN, bodyRef: { owner: AGENT, recordType: 'pending' } };
  const messageDigest = hashA2aMessage(env as never);
  const message = withDelegatedTask({ messageId, role: 'ROLE_USER', parts: [delegatedInputPart(input)] } as never, {
    delegation: { ...grant, salt: grant.salt.toString() } as never, requester: AGENT, skill: 'echo', sender: AGENT,
    bodyHash, bodyRef: env.bodyRef, signature: ('0x' + 'cd'.repeat(65)) as Hex, createdAt: now, recipient: AGENT, chainId: CHAIN,
  } as never);
  return { grant, digest: hashDelegation(grant, CHAIN, DM).toLowerCase(), messageDigest: messageDigest.toLowerCase(), message };
}

const rpc = (task: A2aTaskDO, body: unknown, principal: Address | null = AGENT) =>
  task.fetch(new Request(`https://do.test/rpc?agent=${AGENT}`, { method: 'POST', body: JSON.stringify({ rpc: body, principal: principal ? { agent: principal } : null }) })).then((r) => r.json() as Promise<Record<string, any>>);

describe('the A2A task door records the observation every act rested on (spec 450 M13)', () => {
  it('admission and dispatch each rest on fresh, confirmed act reads — recorded on the task, shown to its party, carried in the posture', async () => {
    const { task, storage } = await harness({ isValidSig: () => true });
    const m = echoMessage();
    const sent = await rpc(task, { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: m.message } });
    const t = sent.result?.task;
    expect(t?.status?.state, JSON.stringify(sent)).toBe('TASK_STATE_SUBMITTED');
    const admission = t.metadata[DOOR_OBSERVATIONS_METADATA].admission as Array<Record<string, unknown>>;
    // The grant's revocation and signature, and the message's signature — every one read from the chain for this act.
    expect(admission.filter((o) => o.digest === m.digest).map((o) => o.kind).sort()).toEqual(['revocation', 'signature']);
    expect(admission.some((o) => o.kind === 'signature' && o.digest === m.messageDigest)).toBe(true);
    for (const o of admission) {
      expect(o.derivation).toBe('chain');
      expect(Number(o.block)).toBeGreaterThan(0);
      expect(o.codeClass).toBe('contract');
      expect(o.custodyEpoch).toBe('1');
      expect(Number(o.notAfter)).toBeLessThanOrEqual(Number(o.observedAt));
      expect(String(o.source)).toBe('test-rpc');
    }

    await task.alarm();
    const got = await rpc(task, { jsonrpc: '2.0', id: 2, method: 'GetTask', params: { id: t.id } });
    expect(got.result?.status?.state, JSON.stringify(got)).toBe('TASK_STATE_COMPLETED');
    const dispatch = got.result.metadata[DOOR_OBSERVATIONS_METADATA].dispatch as Array<Record<string, unknown>>;
    expect(dispatch).toHaveLength(1);
    expect(dispatch[0]).toMatchObject({ kind: 'revocation', digest: m.digest, derivation: 'chain', codeClass: 'contract', custodyEpoch: '1' });
    expect(Number(dispatch[0]!.observedAt)).toBeGreaterThanOrEqual(Number(admission[0]!.observedAt));
    expect(storage.map.has(`a2a:door-authority:${String(t.id).toLowerCase()}`)).toBe(true);
  });

  it('NEGATIVE TWIN: a revocation the chain will not answer is refused at admission — one word, nothing recorded, nothing shown', async () => {
    const { task, storage } = await harness({ isValidSig: () => true, isRevoked: () => { throw new Error('HTTP 429'); } });
    const sent = await rpc(task, { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: echoMessage().message } });
    expect(sent.result).toBeUndefined();
    expect(JSON.stringify(sent.error)).not.toMatch(/429|revoc/i);
    expect([...storage.map.keys()].some((k) => k.startsWith('a2a:door-authority:'))).toBe(false);
  });

  it('NEGATIVE TWIN: a deployment that names no chain answers with fail-closed reads, and the door refuses (no fallback read)', async () => {
    const audit = await realChainEnv();
    const storage = memory();
    // No UNIVERSAL_SIGNATURE_VALIDATOR, no deps: `actReadsOf` cannot build the estate's reads. The old door fell back to
    // a raw `isRevoked` call here; this one refuses.
    const env = { ...audit.env, CHAIN_ID: String(CHAIN), RPC_URL: 'https://test.invalid', DELEGATION_MANAGER: DM, TIMESTAMP_ENFORCER: E.timestamp, ALLOWED_TARGETS_ENFORCER: E.targets, ALLOWED_METHODS_ENFORCER: E.methods };
    const task = new A2aTaskDO({ storage, waitUntil() {} } as never, env as never);
    // The receipt's block stamp still asks for the latest block; no CHECK reads the chain (no eth_call reaches it).
    const calls: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => { calls.push(String(init?.body ?? '')); throw new Error('no network'); }) as never;
    try {
      const sent = await rpc(task, { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: echoMessage().message } });
      expect(sent.result).toBeUndefined();
      expect(calls.filter((b) => /eth_call/.test(b))).toEqual([]);
    } finally { globalThis.fetch = real; }
  });

  it('NEGATIVE TWIN: a grant revoked between admission and dispatch does not run, and the read that refused it is a fresh one', async () => {
    let revoked = false;
    const { task } = await harness({ isValidSig: () => true, isRevoked: () => revoked });
    const sent = await rpc(task, { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: echoMessage().message } });
    revoked = true;
    await task.alarm();
    const got = await rpc(task, { jsonrpc: '2.0', id: 2, method: 'GetTask', params: { id: sent.result.task.id } });
    expect(got.result.status.state).toBe('TASK_STATE_AUTH_REQUIRED');
    expect(got.result.metadata[DOOR_OBSERVATIONS_METADATA].dispatch).toBeUndefined();
  });
});

describe('the Worker mount reads a delegated task from the object (the party test is the mount\'s)', () => {
  it('a marked STORE read answers the task with its observations; an unmarked read with no principal is not found', async () => {
    const { task } = await harness({ isValidSig: () => true });
    const sent = await rpc(task, { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: echoMessage().message } });
    await task.alarm();
    const read = (body: Record<string, unknown>) => task.fetch(new Request(`https://do.test/rpc?agent=${AGENT}`, { method: 'POST', body: JSON.stringify(body) })).then((r) => r.json() as Promise<Record<string, any>>);
    const getTask = { jsonrpc: '2.0', id: 9, method: 'GetTask', params: { id: sent.result.task.id } };
    const stored = await read({ rpc: getTask, principal: null, storeRead: true });
    expect(stored.result.status.state).toBe('TASK_STATE_COMPLETED');
    expect(stored.result.metadata[DOOR_OBSERVATIONS_METADATA].dispatch).toHaveLength(1);
    expect((await read({ rpc: getTask, principal: null })).result).toBeUndefined();
    // The mark only reads: any other method marked as a store read takes the ordinary path (and its party test).
    expect((await read({ rpc: { ...getTask, method: 'CancelTask' }, principal: null, storeRead: true })).result).toBeUndefined();
  });
});

describe('the door checks and the dispatch rule', () => {
  const reads = observedActReads({ isValidSig: () => true });
  it('an unconfirmed read is the unfavourable answer: revoked, and not verified', async () => {
    const closed = observedDoorChecks(failClosedActReads('test', CHAIN));
    expect(await closed.isRevoked(AGENT, ('0x' + '01'.repeat(32)) as Hex)).toBe(true);
    expect(await closed.verifySignature(AGENT, ('0x' + '01'.repeat(32)) as Hex, '0x' as Hex)).toBe(false);
  });
  it('a dispatch with no revocation read made for its act has no observation — the act is refused', async () => {
    const digest = ('0x' + '02'.repeat(32)) as Hex;
    expect(dispatchRevocationRead(digest)).toBeNull(); // outside a pass
    await collectingObservations([], async () => {
      expect(dispatchRevocationRead(digest)).toBeNull(); // a pass that read nothing for it
      await observedDoorChecks(reads).isRevoked(AGENT, digest);
      expect(dispatchRevocationRead(digest)?.kind).toBe('revocation');
      expect(dispatchRevocationRead(('0x' + '03'.repeat(32)) as Hex)).toBeNull(); // another grant's read is not this act's
    });
    expect(DISPATCH_UNOBSERVED).toMatch(/nothing was done/);
  });
  it('the posture flattens each observation; a task without the delegated extension is not the door\'s to annotate', () => {
    expect(doorPosture([{ kind: 'revocation', block: '7' }], { basis: 'delegation' })).toEqual({ basis: 'delegation', observations: 1, 'o0.kind': 'revocation', 'o0.block': '7' });
    const plain = { id: 'x', metadata: {} };
    expect(withDoorObservations(plain, { admission: [] })).toBe(plain);
  });
});
