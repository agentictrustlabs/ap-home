// Spec 445 §8 — under the Home's own audience only a real session passes, at every endpoint, from one place.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { FakeChain } from './fake-chain.test-support';
import { afterEach, describe, expect, it, vi } from 'vitest';

const DIGEST = '0x' + 'ad'.repeat(32);
const SUB = 'eip155:34348:0xeef5ed02e052ee221afcbbd2708919473c4e2b28';
vi.mock('@agenticprimitives/connect', () => ({
  verifyAgentSession: async (t: string) => (t === 'session' ? { ok: true, session: { sub: SUB, principal: { kind: 'passkey', id: DIGEST } } } : t === 'id-token' ? { ok: true, session: { sub: SUB } } : { ok: false, reason: 'bad signature' }),
}));

import { verifySession } from './home-session';

afterEach(() => vi.unstubAllGlobals());
const store = { RPC_URL: 'http://chain.test', AUTH_CODES: { get: async () => null } } as never;
const opts = (expectedAud: string) => ({ keys: [], expectedAud, expectedIss: 'https://home.test' });

describe('verifySession', () => {
  it('passes a Home session under the Home audience', async () => {
    const chain = new FakeChain();
    chain.install();
    const sa = SUB.slice(-42);
    chain.account(sa, { passkeys: [DIGEST] });
    const allowed = async () => (await verifySession('session', opts('demo-sso'), store)).ok;
    expect(await allowed()).toBe(true);
    chain.account(sa, { passkeys: ['0x' + 'bb'.repeat(32)] });
    expect(await allowed()).toBe(false);
    const other = new FakeChain('http://chain.test', 31337);
    other.account(sa, { passkeys: [DIGEST] });
    other.install();
    expect(await allowed()).toBe(false);
  });
  it('refuses a token that names no credential under the Home audience: an id_token is not a session', async () => {
    expect(await verifySession('id-token', opts('demo-sso'), store)).toEqual({ ok: false, reason: 'not_a_home_session' });
  });
  it('leaves a verify under an app audience as it was: some endpoints take an app token on purpose', async () => {
    expect((await verifySession('id-token', opts('seed-bible-reader'), store)).ok).toBe(true);
  });
  it('passes a failure through unchanged', async () => {
    expect(await verifySession('junk', opts('demo-sso'), store)).toEqual({ ok: false, reason: 'bad signature' });
  });
});

describe('the server', () => {
  it('verifies a session in one place only', () => {
    const root = join(__dirname, '..');
    const files: string[] = [];
    const walk = (d: string): void => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) files.push(p); } };
    walk(root);
    const direct = files.filter((f) => !f.endsWith('home-session.ts') && /verifyAgentSession\s*[(:,}]|verifyAgentSession\s+as\b/.test(readFileSync(f, 'utf8').replace(/\/\/.*$/gm, '')));
    expect(direct.map((f) => f.slice(root.length + 1))).toEqual([]);
  });
});
