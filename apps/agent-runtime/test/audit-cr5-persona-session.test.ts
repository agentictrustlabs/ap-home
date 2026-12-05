// Negative twins for audit 2026-12-02 CR-5, runtime half (P5b-1): the Home's `demo-signin as=<VICTIM>` mints a
// custody-grade session for the victim whose credential is the PERSONA's seeded EOA. A session stands for its subject
// only when its EOA credential custodies that subject on chain — so the forged session reaches none of the victim's own
// records, while a roster persona's own session (its key custodies it) still does.
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { InteractionsDO, type InteractionsDeps } from '../src/interactions-do.js';
import { verifyOwnRecordsSession } from '../src/custody-oidc.js';
import { withRealAudit } from './helpers/audit-store.js';

const VICTIM = '0x2222222222222222222222222222222222222222';
const PERSONA = '0x3333333333333333333333333333333333333333';
const PERSONA_EOA = '0x9999999999999999999999999999999999999999';
const CHAIN = 84532;
const BROKER_ISS = 'https://home.example.test';
const AUD = 'demo-sso';
const JWKS_URL = 'https://home.example.test/.well-known/jwks.json';
const KID = 'test-key-1';
const caip = (a: string) => `eip155:${CHAIN}:${a}`;
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

let signer: CryptoKey; let jwks: unknown; let restore: () => void;
beforeAll(async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: KID, alg: 'ES256', use: 'sig' }] };
  signer = kp.privateKey;
});
beforeEach(() => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(typeof input === 'string' || input instanceof URL ? input : (input as Request).url);
    return new Response(JSON.stringify(url.includes('jwks') ? jwks : { ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  restore = () => { globalThis.fetch = original; };
});
afterEach(() => restore());

/** The Home session `demo-signin` mints (demo-accounts.ts): principal = the persona's seeded EOA, marked `madeBy:
 *  "demo-persona"` (spec 448 rule 3), sub = whoever `as` named. */
async function homeSession(sub: string, kind = 'siwe-eoa', id = PERSONA_EOA, madeBy: string | null = 'demo-persona') {
  const now = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const p = { iss: BROKER_ISS, aud: AUD, sub: caip(sub), iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { kind, id, assurance: 'onchain-confirmed', role: 'custody-grade', ...(madeBy ? { madeBy } : {}) } };
  const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'agent-session+jwt' })))}.${b64url(enc.encode(JSON.stringify(p)))}`;
  return `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(si))))}`;
}

const env = { RPC_URL: 'https://rpc.example.test', CHAIN_ID: String(CHAIN), MCP_URL: 'https://mcp.example.test', BROKER_ISS, BROKER_JWKS_URL: JWKS_URL, DEMO_SSO_AUD: AUD };
/** On chain: the persona's seeded EOA custodies the persona, and nothing else. */
const isCustodian = async (account: string, credential: string) => account.toLowerCase() === PERSONA && credential.toLowerCase() === PERSONA_EOA;

describe('the own-records routes refuse a session whose credential does not custody its subject (audit CR-5)', () => {
  it('returns a private workload identifier only for the verified Home subject', async () => {
    const { default: worker } = await import('../src/index.js');
    const deployed = { ...env, WIMSE_TRUST_DOMAIN: 'estate.example' } as never;
    const origin = 'https://estate.example/workload-identities/me';
    const anonymous = await worker.fetch(new Request(origin), deployed);
    expect(anonymous.status).toBe(401);
    for (const subject of [PERSONA, VICTIM]) {
      const token = await homeSession(subject, 'passkey', 'credential', null);
      const own = await worker.fetch(new Request(origin, { headers: { authorization: 'Bearer ' + token } }), deployed);
      expect(own.status).toBe(200);
      expect(own.headers.get('cache-control')).toContain('no-store');
      expect(await own.json()).toEqual({ agentId: caip(subject), identifier: `wimse://estate.example/agent/eip155/${CHAIN}/${subject}` });
    }
  });
  it('the forged `as=` session for a non-roster person is refused; the persona\'s own session passes', async () => {
    const forged = await verifyOwnRecordsSession(await homeSession(VICTIM), env, isCustodian);
    expect(forged.ok).toBe(false);
    const own = await verifyOwnRecordsSession(await homeSession(PERSONA), env, isCustodian);
    expect(own.ok).toBe(true);
    // An unmarked session — a passkey, or an ordinary wallet's siwe-eoa — is not a demo session and passes on the
    // session alone (spec 448 §D: the mark is read, never the credential kind).
    const passkey = await verifyOwnRecordsSession(await homeSession(VICTIM, 'passkey', 'cred-1', null), env, isCustodian);
    expect(passkey.ok).toBe(true);
    const walletSession = await verifyOwnRecordsSession(await homeSession(VICTIM, 'siwe-eoa', '0x' + '8'.repeat(40), null), env, isCustodian);
    expect(walletSession.ok).toBe(true);
    // A failed chain read is no answer: refused.
    const down = await verifyOwnRecordsSession(await homeSession('0x' + '7'.repeat(40)), env, async () => { throw new Error('rpc down'); });
    expect(down.ok).toBe(false);
  });

  it('the interactions object refuses the forged session on the owner path and on the owner ops', async () => {
    const store = new Map<string, unknown>();
    const deps: InteractionsDeps = { isCustodian: async (a, c) => isCustodian(a, c), async erc1271() { return true; } };
    const dobj = new InteractionsDO(
      { id: { name: VICTIM }, storage: { async get(k: string) { return store.get(k); }, async put(k: string, v: unknown) { store.set(k, v); }, async delete(k: string) { store.delete(k); }, async list() { return new Map(); } }, waitUntil() {} } as unknown as DurableObjectState,
      withRealAudit(env) as unknown as ConstructorParameters<typeof InteractionsDO>[1], deps,
    );
    const token = await homeSession(VICTIM);
    const call = async (op: string, extra: Record<string, unknown> = {}) => dobj.fetch(new Request(`https://do.test/interactions/${VICTIM}/${op}`, { method: 'POST', body: JSON.stringify({ session: token, ...extra }), headers: { 'Content-Type': 'application/json' } }));
    const inbox = await call('inbox.get');
    expect([401, 403]).toContain(inbox.status);
    const autowork = await call('autowork.enable');
    expect(autowork.status).toBe(403);
    expect(((await autowork.json()) as { code?: string }).code).toBe('credential_not_custodian');
    const host = await call('runtime.host.put', { host: { v: 1, kind: 'container' } });
    expect(host.status).toBe(403);
    expect(store.get('runtime.host')).toBeUndefined();
  });
});
