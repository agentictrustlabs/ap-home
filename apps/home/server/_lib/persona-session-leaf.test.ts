// The headless persona sign-in renews the person's DEL-001 session leaf the way a browser Home open does (session.tsx →
// activateInteractionsIfNeeded): only when the object says it lapsed, with the persona's key, through the same builder.
import { describe, it, expect } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { recoverMessageAddress, type Hex } from 'viem';
import { renewPersonaSessionLeafIfLapsed } from './persona-session-leaf';

const key = privateKeyToAccount(`0x${'4'.repeat(64)}`);
const ALICE = '0x3d5d90c8f34cdb2af7fbf056b9a131e201421bd3';
const SESSION_KEY = '0x00000000000000000000000000000000000005e5';
const signHash = (d: Hex) => key.signMessage({ message: { raw: d } });

function ports(status: Record<string, unknown>, grant: { status: number; body: Record<string, unknown> } = { status: 200, body: { ok: true } }, sk: { ok?: boolean; address?: string } = { ok: true, address: SESSION_KEY }) {
  const calls: Array<{ op: string; body: Record<string, unknown> }> = [];
  return {
    calls,
    call: async (op: string, body: Record<string, unknown>) => { calls.push({ op, body }); return op === 'status' ? { status: 200, body: status } : grant; },
    get: async () => sk,
    signHash,
  };
}

describe('renewPersonaSessionLeafIfLapsed', () => {
  it('a current grant with a live leaf is left alone — one status read, nothing signed', async () => {
    const p = ports({ ok: true, granted: true, current: true, leafLive: true });
    expect(await renewPersonaSessionLeafIfLapsed(ALICE, 'tok', p)).toEqual({ renewed: false, current: true });
    expect(p.calls.map((c) => c.op)).toEqual(['status']);
  });

  it('a LAPSED leaf (the live 2026-12-02 state: leafLive false) is re-signed by the persona key and stored under her session', async () => {
    const p = ports({ ok: true, granted: true, current: false, leafLive: false, leafAudienceOk: true });
    expect(await renewPersonaSessionLeafIfLapsed(ALICE, 'tok', p)).toEqual({ renewed: true });
    const put = p.calls.find((c) => c.op === 'grant')!;
    expect(put.body.session).toBe('tok');
    const grant = put.body.delegation as { delegator: string; signature: Hex };
    const leaf = put.body.sessionLeaf as { delegator: string; delegate: string; signature: Hex };
    expect(grant.delegator.toLowerCase()).toBe(ALICE);
    expect(leaf.delegator.toLowerCase()).toBe(ALICE);
    expect(leaf.delegate.toLowerCase()).toBe(SESSION_KEY);
    expect(leaf.signature).toMatch(/^0x[0-9a-f]{130}$/);
    void recoverMessageAddress;
  });

  it('a refused store is said, never swallowed', async () => {
    const p = ports({ granted: true, current: false, leafLive: false }, { status: 409, body: { error: 'this wire does not carry the interactions scope set — not stored' } });
    expect(await renewPersonaSessionLeafIfLapsed(ALICE, 'tok', p)).toEqual({ renewed: false, error: 'this wire does not carry the interactions scope set — not stored' });
  });

  it('no session key published ⇒ no leaf, said', async () => {
    const p = ports({ granted: true, leafLive: false }, undefined, { ok: false });
    expect(await renewPersonaSessionLeafIfLapsed(ALICE, 'tok', p)).toMatchObject({ renewed: false, error: expect.stringContaining('no interactions-session key') });
  });
});
