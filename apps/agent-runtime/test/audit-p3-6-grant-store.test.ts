// Negative twin for audit 2026-12-02 P3-6: `grant` / `grant.delivery.put` take no session (the enable ceremony stores
// them before one exists) and overwrote the principal's grant with ANY principal-signed wire to the service delegate —
// a narrower read grant (every op then 409 stale: a denial of service) or a revoked one.
import { describe, it, expect } from 'vitest';
import { InteractionsDO, type InteractionsDeps, REQUIRED_SCOPES } from '../src/interactions-do.js';
import { buildVaultRecordScopeCaveat } from '@agenticprimitives/delegation';

const ALICE = '0x2222222222222222222222222222222222222222';
const SVC = '0x4444444444444444444444444444444444444444';
const wire = (resources: string[]) => {
  const scope = buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources, ops: ['read', 'write'] }] as Parameters<typeof buildVaultRecordScopeCaveat>[0]);
  return { delegator: ALICE, delegate: SVC, authority: `0x${'0'.repeat(64)}`, caveats: [{ enforcer: scope.enforcer, terms: scope.terms, args: '0x' }], salt: '7', signature: `0x${'ab'.repeat(65)}` };
};
const make = (revoked: boolean) => {
  const store = new Map<string, unknown>();
  const deps: InteractionsDeps = { async erc1271() { return true; }, async isRevoked() { return revoked; } };
  const dobj = new InteractionsDO(
    { id: { name: ALICE }, storage: { async get(k: string) { return store.get(k); }, async put(k: string, v: unknown) { store.set(k, v); }, async delete(k: string) { store.delete(k); }, async list() { return new Map(); } }, waitUntil() {} } as unknown as DurableObjectState,
    { RPC_URL: 'https://rpc.example.test', CHAIN_ID: '84532', DELEGATION_MANAGER: '0x' + '3'.repeat(40), INTERACTIONS_SERVICE_SA: SVC } as unknown as ConstructorParameters<typeof InteractionsDO>[1], deps,
  );
  const put = (op: string, w: unknown) => dobj.fetch(new Request(`https://do.test/interactions/${ALICE}/${op}`, { method: 'POST', body: JSON.stringify({ delegation: w }), headers: { 'Content-Type': 'application/json' } }));
  return { store, put };
};

describe('the stored grant is replaced only by a live, complete wire (audit P3-6)', () => {
  it('a narrower wire to the same delegate (a read grant) is refused, and the stored grant stands', async () => {
    const { store, put } = make(false);
    expect((await put('grant', wire([...REQUIRED_SCOPES]))).status).toBe(200);
    const before = JSON.stringify(store.get('state'));
    expect((await put('grant', wire(['vault:inbox.data']))).status).toBe(409);
    expect(JSON.stringify(store.get('state'))).toBe(before);
  });
  it('a revoked grant or delivery grant is refused', async () => {
    const { store, put } = make(true);
    expect((await put('grant', wire([...REQUIRED_SCOPES]))).status).toBe(403);
    expect((await put('grant.delivery.put', wire(['vault:inbox.data']))).status).toBe(403);
    expect(store.get('state')).toBeUndefined();
  });
});
