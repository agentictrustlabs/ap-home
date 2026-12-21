// REVIEW L-4: two turns that loaded the same parked run (the Home and a connected client, a double click) both ran it — an
// uncounted step (a self-acting write, a read) ran twice. A resume now CLAIMS the run before it runs anything: the claim is
// the loaded checkpoint written as the run's next generation, and the REAL task object (`A2aTaskDO` → the package's run
// storage) accepts only the immediate successor. Through the route: `durableObjectRunStore` over a namespace of real DOs.
import { describe, it, expect } from 'vitest';
import { durableObjectRunStore } from '@agenticprimitives/service-host/cloudflare';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
const { claimRunForTurn } = await import('../src/harness-runs.js');
const { A2aTaskDO } = await import('../src/a2a-task-do.js');
const { observedActReads } = await import('./helpers/observed-chain.js');

const MARKER = 'internal-marker-secret';
const ALICE = '0x00000000000000000000000000000000000000a1';
function taskNamespace() {
  const objects = new Map<string, InstanceType<typeof A2aTaskDO>>();
  const env = { RPC_URL: 'https://rpc.example.test', CHAIN_ID: '34348', DELEGATION_MANAGER: '0x0000000000000000000000000000000000000010', A2A_INTERNAL_MARKER: MARKER, A2A_CUSTODY_BRIDGE_SECRET: MARKER } as never;
  const objectFor = (name: string) => {
    if (!objects.has(name)) {
      const m = new Map<string, unknown>();
      const storage = { async get(k: string) { return structuredClone(m.get(k)); }, async put(k: string, v: unknown) { m.set(k, structuredClone(v)); }, async delete(k: string) { return m.delete(k); }, async list() { return new Map(m); }, async setAlarm() {}, async getAlarm() { return null; }, async deleteAlarm() {} };
      objects.set(name, new A2aTaskDO({ storage } as never, env, { authorityReads: observedActReads({ isValidSig: () => true }) }));
    }
    return objects.get(name)!;
  };
  return { idFromName: (n: string) => n, get: (id: string) => ({ fetch: (r: Request) => objectFor(id).fetch(r) }) } as unknown as DurableObjectNamespace;
}
const parked = { runRef: 'run-1', message: 'write my note', addressee: ALICE, asker: ALICE, presented: [], supplied: [], awaiting: { kind: 'data', prompt: 'which?', stepRef: 's1', expiresAt: Date.now() + 60_000 }, createdAt: Date.now(), updatedAt: Date.now() } as never;

describe('one turn advances a parked run (REVIEW L-4)', () => {
  it('NEGATIVE TWIN: of two turns that loaded the same checkpoint, exactly one claims it — the other runs nothing', async () => {
    const store = durableObjectRunStore(taskNamespace(), () => ({ 'x-ap-internal': MARKER }));
    await store.save(parked);
    const loadedA = (await store.load(ALICE, 'run-1'))!;
    const loadedB = (await store.load(ALICE, 'run-1'))!;
    const claims = await Promise.all([claimRunForTurn(store, loadedA), claimRunForTurn(store, loadedB)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
  });
  it('the turn that holds it parks (an unfenced write, as before) and the NEXT resume claims again', async () => {
    const store = durableObjectRunStore(taskNamespace(), () => ({ 'x-ap-internal': MARKER }));
    await store.save(parked);
    expect(await claimRunForTurn(store, (await store.load(ALICE, 'run-1'))!)).toBe(true);
    await store.save({ ...(parked as object), updatedAt: Date.now() + 1 } as never);
    expect(await claimRunForTurn(store, (await store.load(ALICE, 'run-1'))!)).toBe(true);
  });
  it('a store error other than a lost claim is not swallowed', async () => {
    await expect(claimRunForTurn({ save: async () => { throw new Error('DO unreachable'); } }, parked)).rejects.toThrow('DO unreachable');
  });
});
