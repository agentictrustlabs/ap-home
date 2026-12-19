// Audit 2026-12-02 CR-4 (rule 1), HOME-integration sweep: `/connect/workspace-invite`'s custodian leg let anyone stash an
// invitation into any workspace once THEIR OWN `related:` link to it said "steward" — a link any signed-in person can write.
// The stash is now accepted only when the grant it carries is the workspace's own (delegator the workspace, delegate the
// member, verified on chain).
import { describe, it, expect, vi, beforeEach } from 'vitest';

// This route fixture has an active passkey only for its signed-in test subjects.
vi.mock('../_lib/session-custody', async (original) => ({
  ...await original<typeof import('../_lib/session-custody')>(),
  currentPasskey: async (_env: unknown, sub: string, digest: string) => digest === '0x' + 'ab'.repeat(32) && ([ATTACKER, MEMBER, OWNER, WS].some(a => sub === 'eip155:28190:' + a)),
}));
vi.mock('@agenticprimitives/connect', async (orig) => ({
  ...(await orig<object>()),
  importJwks: async () => [],
  verifyAgentSession: async (token: string) => (token.startsWith('tok:') ? { ok: true, session: { sub: `eip155:28190:${token.slice(4)}`, principal: { kind: 'passkey', id: '0x' + 'ab'.repeat(32) } } } : { ok: false, reason: 'bad' }),
}));
vi.mock('../_lib/server-broker', async (orig) => ({ ...(await orig<object>()), getServer: async () => ({ jwks: {} }), ownIssuer: () => () => true }));
/** The chain: only a grant whose signature is the workspace's verifies. */
vi.mock('../_lib/verify-delegation', () => ({ verifyDelegation: async (_e: unknown, d: { signature?: string }) => (d.signature === '0xworkspace' ? { ok: true, digest: '0x' } : { ok: false, reason: 'signature did not verify' }) }));
const { onRequestPost } = await import('./workspace-invite');

const WS = '0x' + '1'.repeat(40); const ATTACKER = '0x' + '2'.repeat(40); const MEMBER = '0x' + '3'.repeat(40); const OWNER = '0x' + '4'.repeat(40);
let m: Map<string, string>; let env: never;
beforeEach(() => {
  m = new Map();
  env = { AUTH_CODES: { get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => void m.set(k, v), delete: async (k: string) => void m.delete(k),
    compareAndSet: async (k: string, expected: string, value: string | null) => {
      if (m.get(k) !== expected) return false;
      if (value === null) m.delete(k); else m.set(k, value);
      return true;
    } } } as never;
});
const post = (who: string, body: unknown) => onRequestPost({ request: new Request('https://h/connect/workspace-invite', { method: 'POST', headers: { authorization: `Bearer tok:${who}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }), env } as never);

describe('an invitation into a workspace is the workspace\'s own (audit CR-4)', () => {
  it('a self-written "steward" link and a grant the workspace did not sign stash nothing', async () => {
    m.set(`related:${ATTACKER}:${WS}`, JSON.stringify({ relationship: 'steward' }));
    const r = await post(ATTACKER, { workspace: WS, member: MEMBER, delegation: { delegator: WS, delegate: MEMBER, caveats: [], salt: '1', signature: '0xforged' } });
    expect(r.status).toBe(403);
    expect([...m.keys()].some((k) => k.startsWith('wsinvite:'))).toBe(false);
  });
  it('the workspace\'s own signed grant to the member is stashed', async () => {
    const r = await post(OWNER, { workspace: WS, member: MEMBER, delegation: { delegator: WS, delegate: MEMBER, caveats: [], salt: '1', signature: '0xworkspace' } });
    expect(r.status).toBe(200);
  });
});


describe('joining from an invitation', () => {
  const offer = () => post(OWNER, { workspace: WS, member: MEMBER, delegation: { delegator: WS, delegate: MEMBER, signature: '0xworkspace' } });
  const claim = (attempt?: string, who = MEMBER) => post(who, { workspace: WS, claim: true, member: MEMBER, attempt });
  const finish = (receipt: string) => post(MEMBER, { workspace: WS, complete: receipt });

  it('resumes the same interrupted join, and spends the offer only once', async () => {
    await offer();
    const attempt = crypto.randomUUID();
    expect((await claim(attempt, ATTACKER)).status).toBe(403);
    const first = await (await claim(attempt)).json();
    expect(first.invite.member).toBe(MEMBER);
    expect((await (await claim(attempt)).json()).receipt).toBe(first.receipt);
    expect((await claim(crypto.randomUUID())).status).toBe(409);
    expect((await claim()).status).toBe(409);
    await post(ATTACKER, { workspace: WS, complete: first.receipt });
    expect((await claim(attempt)).status).toBe(200);
    expect((await finish(first.receipt)).status).toBe(200);
    expect((await finish(first.receipt)).status).toBe(200);
    expect((await claim(attempt)).status).toBe(404);
  });

  it('preserves a replacement offer across a late acknowledgement and bounds the retry window', async () => {
    await offer();
    const attempt = crypto.randomUUID();
    const { receipt } = await (await claim(attempt)).json();
    await offer();
    await finish(receipt);
    const next = await (await claim(attempt)).json();
    expect(next.receipt).not.toBe(receipt);
    await finish(receipt);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000);
    try { expect((await claim(attempt)).status).toBe(404); } finally { clock.mockRestore(); }
  });

  it('keeps the invitation pending when Home cannot persist the member marker', async () => {
    await offer();
    const { AUTH_CODES } = env as { AUTH_CODES: { put: (k: string, v: string) => Promise<void> } };
    const unavailable = vi.spyOn(AUTH_CODES, 'put').mockResolvedValue(undefined);
    const attempt = crypto.randomUUID();
    expect((await claim(attempt)).status).toBe(503);
    unavailable.mockRestore();
    expect((await claim(attempt)).status).toBe(200);
  });

  it('gives only one of two competing attempts the signed grant and still supports earlier invitation links', async () => {
    await offer();
    const results = await Promise.all([claim(crypto.randomUUID()), claim(crypto.randomUUID())]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    await offer();
    expect((await claim()).status).toBe(200);
    expect((await claim()).status).toBe(404);
  });
});
