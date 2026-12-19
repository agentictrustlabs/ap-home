// Audit 2026-12-02 CR-5 tail (HOME-integration review item 6): demo sessions a Home issued BEFORE it marked them carry no
// `madeBy` and live up to 12 hours, and an unmarked session is not judged by the demo rule — so `as=<anyone>` sessions
// minted before the deploy kept working after it. With SESSION_PROVENANCE_CUTOVER set to the deploy instant, a session
// with no provenance claim issued before it must sign in again.
import { installPasskeyRpc } from './stubs/passkey-custody.js';
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { verifyHomeSession, predatesProvenance } from '../src/custody-oidc.js';

const ISS = 'https://home.example.test'; const KID = 'k1'; const SA = '0x2222222222222222222222222222222222222222';
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
let signer: CryptoKey; let jwks: unknown; let restore: () => void;
beforeAll(async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: KID, alg: 'ES256', use: 'sig' }] }; signer = kp.privateKey;
});
beforeEach(() => {
  const o = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(jwks))) as typeof fetch;
  installPasskeyRpc(84532, [[SA, '0x' + 'a1'.repeat(32)]]);
  restore = () => { globalThis.fetch = o; };
});
afterEach(() => restore());
async function session(iat: number, principal: Record<string, unknown>) {
  const enc = new TextEncoder();
  const p = { iss: ISS, aud: 'demo-sso', sub: `eip155:84532:${SA}`, iat, exp: iat + 43_200, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { assurance: 'onchain-confirmed', role: 'custody-grade', ...principal } };
  const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'agent-session+jwt' })))}.${b64url(enc.encode(JSON.stringify(p)))}`;
  return `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(si))))}`;
}
const now = Math.floor(Date.now() / 1000);
const CUT = String(now - 600);
const env = (cut?: string) => ({ CHAIN_ID: '84532', RPC_URL: 'https://rpc.example.test', BROKER_ISS: ISS, BROKER_JWKS_URL: `${ISS}/jwks`, DEMO_SSO_AUD: 'demo-sso', ...(cut ? { SESSION_PROVENANCE_CUTOVER: cut } : {}) });

describe('sessions issued before the provenance cut-over sign in again (audit CR-5 tail)', () => {
  it('an unmarked session from before the cut-over is refused; one issued after it is not', async () => {
    const old = await session(now - 3_600, { kind: 'siwe-eoa', id: '0x' + '5'.repeat(40) });
    const r = await verifyHomeSession(old, env(CUT));
    expect(r.ok).toBe(false);
    expect(r.ok ? 0 : r.status).toBe(401);
    expect((await verifyHomeSession(await session(now - 60, { kind: 'passkey', id: '0x' + 'a1'.repeat(32) }), env(CUT))).ok).toBe(true);
  });
  it('without a cut-over nothing changes; an unparseable cut-over refuses unmarked sessions rather than none', async () => {
    const old = await session(now - 3_600, { kind: 'passkey', id: '0x' + 'a1'.repeat(32) });
    expect((await verifyHomeSession(old, env())).ok).toBe(true);
    expect(predatesProvenance(undefined, now, 'not a date')).toBe(true);
    expect(predatesProvenance('demo-persona', now - 3_600, CUT)).toBe(false);
    expect(predatesProvenance(undefined, now - 3_600, new Date((now - 600) * 1000).toISOString())).toBe(true);
  });
});
