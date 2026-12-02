// Audit 2026-12-02 CR-4 (rule 1), HOME-integration sweep: `/connect/workspace-invite`'s custodian leg let anyone stash an
// invitation into any workspace once THEIR OWN `related:` link to it said "steward" — a link any signed-in person can write.
// The stash is now accepted only when the grant it carries is the workspace's own (delegator the workspace, delegate the
// member, verified on chain).
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@agenticprimitives/connect', async (orig) => ({
  ...(await orig<object>()),
  importJwks: async () => [],
  verifyAgentSession: async (token: string) => (token.startsWith('tok:') ? { ok: true, session: { sub: `eip155:28190:${token.slice(4)}`, principal: { kind: 'passkey' } } } : { ok: false, reason: 'bad' }),
}));
vi.mock('../_lib/server-broker', async (orig) => ({ ...(await orig<object>()), getServer: async () => ({ jwks: {} }), ownIssuer: () => () => true }));
/** The chain: only a grant whose signature is the workspace's verifies. */
vi.mock('../_lib/verify-delegation', () => ({ verifyDelegation: async (_e: unknown, d: { signature?: string }) => (d.signature === '0xworkspace' ? { ok: true, digest: '0x' } : { ok: false, reason: 'signature did not verify' }) }));
const { onRequestPost } = await import('./workspace-invite');

const WS = '0x' + '1'.repeat(40); const ATTACKER = '0x' + '2'.repeat(40); const MEMBER = '0x' + '3'.repeat(40); const OWNER = '0x' + '4'.repeat(40);
let m: Map<string, string>; let env: never;
beforeEach(() => {
  m = new Map();
  env = { AUTH_CODES: { get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => void m.set(k, v), delete: async (k: string) => void m.delete(k) } } as never;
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
