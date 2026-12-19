// Audit 2026-12-02 CR-4 (rule 1: a principal is taken from verified evidence, never from an argument) — the two routes no
// branch touched (HOME-integration review item 4):
//   /relationships/credential/revoke/preview took `holder` from the body and answered whether THAT person holds a
//     membership credential with an organization — private linkage (ADR-0025) to any signed-in stranger;
//   /relationships/credential/revoke took `holder` from the body and never verified the credential it read there, so a
//     person could write a fabricated credential naming a victim into her own vault and have a revocation written into
//     the VICTIM's vault with the runtime's grant.
import { fixturePasskey, installPasskeyRpc } from './stubs/passkey-custody.js';
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { decodeFunctionData, parseAbi, type Address, type Hex } from 'viem';
import { relationshipCredentialDigest, relationshipCredentialRecordType, relationshipRevocationRecordType, type RelationshipCredentialV1 } from '@agenticprimitives/agent-relationships';
import app from '../src/index.js';

const ORIGIN = 'https://app.example.test';
const P = '0x2222222222222222222222222222222222222222'; // the attacker
const Q = '0x3333333333333333333333333333333333333333'; // the victim, a member of O
const O = '0x4444444444444444444444444444444444444444'; // the organization
const VALIDATOR = '0x' + '9'.repeat(40);
const CHAIN = 84532; const RPC = 'https://rpc.example.test'; const KID = 'k1'; const ISS = 'https://home.example.test';
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
/** A signature the validator accepts for `signer` (over any digest — what is under test is WHO, not the hash). */
const sigOf = (signer: string) => (`0x${signer.slice(2).toLowerCase()}${'11'.repeat(45)}`) as Hex;
// These signatures are valid only for the exact digest passed to the test account.
const sigOn = (signer: string, digest: string) => (`0x${signer.slice(2).toLowerCase()}${digest.slice(2)}${'22'.repeat(13)}`) as Hex;
const ISVALID = parseAbi(['function isValidSig(address signer, bytes32 hash, bytes signature) returns (bool)']);
const IS1271 = parseAbi(['function isValidSignature(bytes32 hash, bytes signature) returns (bytes4)']);

let signer: CryptoKey; let jwks: unknown; let restore: () => void;
let vaults: Map<string, Map<string, unknown>>; let surveyed: string[];
beforeAll(async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: KID, alg: 'ES256', use: 'sig' }] }; signer = kp.privateKey;
});
beforeEach(() => {
  vaults = new Map([[P, new Map()], [Q, new Map()], [O, new Map()]]); surveyed = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === 'string' || input instanceof URL ? input : (input as Request).url);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('jwks')) return json(jwks);
    if (url.startsWith(RPC)) {
      const m = JSON.parse(String(init?.body ?? '{}'));
      const one = (x: { id: number; method: string; params: Array<{ to?: string; data?: string }> }) => {
        let ok = false;
        // aims-w2 H4: every signer here is a contract account — the read asks its code first, then the ACCOUNT's own ERC-1271.
        if (x.method === 'eth_getCode') return { jsonrpc: '2.0', id: x.id, result: '0x6001' };
        if (x.method === 'eth_call' && String(x.params[0]?.to).toLowerCase() === VALIDATOR) {
          try { const d = decodeFunctionData({ abi: ISVALID, data: x.params[0]!.data as Hex }); ok = [sigOf(d.args[0]), sigOn(d.args[0],d.args[1])].includes(d.args[2]); } catch { ok = false; }
        } else if (x.method === 'eth_call') {
          try { const d = decodeFunctionData({ abi: IS1271, data: x.params[0]!.data as Hex }); ok = [sigOf(String(x.params[0]!.to)),sigOn(String(x.params[0]!.to),d.args[0])].includes(d.args[1]); } catch { ok = false; }
          if (ok) return { jsonrpc: '2.0', id: x.id, result: '0x1626ba7e' + '00'.repeat(28) };
        }
        return { jsonrpc: '2.0', id: x.id, result: '0x' + (ok ? '1' : '0').padStart(64, '0') };
      };
      return json(Array.isArray(m) ? m.map(one) : one(m));
    }
    return json({});
  }) as typeof fetch;
  installPasskeyRpc(CHAIN, [P, Q]);
  restore = () => { globalThis.fetch = original; };
});
afterEach(() => restore());

async function session(sub: string) {
  const now = Math.floor(Date.now() / 1000); const enc = new TextEncoder();
  const p = { iss: ISS, aud: 'demo-sso', sub: `eip155:${CHAIN}:${sub}`, iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { kind: 'passkey', id: fixturePasskey(sub), assurance: 'onchain-confirmed', role: 'custody-grade' } };
  const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'agent-session+jwt' })))}.${b64url(enc.encode(JSON.stringify(p)))}`;
  return `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(si))))}`;
}
/** Each principal's interactions object, as far as these routes reach it: survey, read and write its vault. */
const INTERACTIONS = {
  idFromName: (n: string) => n,
  get: (n: string) => ({
    fetch: async (req: Request) => {
      const op = new URL(req.url).pathname.split('/').pop();
      const body = (await req.json().catch(() => ({}))) as { recordType?: string; record?: unknown };
      const v = vaults.get(String(n).toLowerCase()) ?? new Map();
      if (op === 'internal.coordination.vaultSurvey') { surveyed.push(String(n)); return new Response(JSON.stringify({ ok: true, records: [...v.keys()].map((recordType) => ({ recordType })) })); }
      if (op === 'internal.coordination.vaultRead') return new Response(JSON.stringify({ ok: true, data: v.get(String(body.recordType)) ?? null }));
      if (op === 'internal.coordination.vaultWrite') { v.set(String(body.recordType), body.record); return new Response(JSON.stringify({ ok: true })); }
      return new Response(JSON.stringify({ ok: false, error: `no ${op}` }), { status: 404 });
    },
  }),
};
const env = () => ({ CHAIN_ID: String(CHAIN), RPC_URL: RPC, ALLOWED_ORIGINS: ORIGIN, CSRF_SECRET: 'ab'.repeat(32), BROKER_ISS: ISS, BROKER_JWKS_URL: `${ISS}/jwks`, DEMO_SSO_AUD: 'demo-sso', UNIVERSAL_SIGNATURE_VALIDATOR: VALIDATOR, A2A_INTERNAL_MARKER: 'm', INTERACTIONS }) as unknown as Parameters<typeof app.fetch>[1];
async function post(path: string, body: unknown) {
  const e = env();
  const t = await app.fetch(new Request('https://a2a.example.test/auth/csrf', { headers: { origin: ORIGIN } }), e);
  const token = ((await t.json().catch(() => ({}))) as { token?: string }).token ?? '';
  const cookie = (t.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  return app.fetch(new Request(`https://a2a.example.test${path}`, { method: 'POST', headers: { origin: ORIGIN, cookie, 'x-csrf-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body) }), e);
}
function credential(subject: string, object: string, sigs: { subject: Hex; object: Hex }): RelationshipCredentialV1 {
  const body = { type: 'ap.relationship-credential.v1' as const, kind: 'has-member' as const, subject: subject as Address, object: object as Address, chainId: CHAIN, issuedAt: '2026-11-01T00:00:00.000Z', termsDigest: ('0x' + '0'.repeat(64)) as Hex };
  return { ...body, signatures: sigs };
}
const put = (holder: string, c: RelationshipCredentialV1) => { const d = relationshipCredentialDigest(c); vaults.get(holder)!.set(relationshipCredentialRecordType(d), c); return d; };

describe('/relationships/credential/revoke/preview answers only for a vault the session stands for (audit CR-4)', () => {
  it('a stranger asking about another person\'s membership is refused, and that person\'s vault is never surveyed', async () => {
    put(Q, credential(Q, O, { subject: sigOf(Q), object: sigOf(O) }));
    const r = await post('/relationships/credential/revoke/preview', { session: await session(P), holder: Q, subject: Q, object: O, unilateral: 'subject' });
    expect(r.status).toBe(403);
    expect(surveyed).toEqual([]);
  });
  it('the member asking about her own credential is answered', async () => {
    const d = put(Q, credential(Q, O, { subject: sigOf(Q), object: sigOf(O) }));
    const r = await post('/relationships/credential/revoke/preview', { session: await session(Q), holder: Q, subject: Q, object: O, unilateral: 'subject' });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { credential?: string }).credential).toBe(d);
  });
});

describe('/relationships/credential/revoke revokes only a verified credential, from a vault the session stands for (audit CR-4)', () => {
  it('a fabricated credential naming a victim, in the attacker\'s own vault, writes nothing into the victim\'s vault', async () => {
    const forged = put(P, credential(Q, P, { subject: ('0x' + '22'.repeat(65)) as Hex, object: sigOf(P) }));
    const r = await post('/relationships/credential/revoke', { session: await session(P), holder: P, credential: forged, unilateral: 'object', signatures: { object: sigOf(P) } });
    expect(r.status).toBe(403);
    expect([...vaults.get(Q)!.keys()].some((k) => k.startsWith('relationship.revocation') || k.includes('revocation'))).toBe(false);
  });
  it('naming another person\'s vault as the holder is refused before it is read', async () => {
    const d = put(Q, credential(Q, O, { subject: sigOf(Q), object: sigOf(O) }));
    const r = await post('/relationships/credential/revoke', { session: await session(P), holder: Q, credential: d, unilateral: 'subject', signatures: { subject: sigOf(Q) } });
    expect(r.status).toBe(403);
    expect(vaults.get(Q)!.size).toBe(1);
  });
  it('the member leaving revokes her verified credential: both copies written', async () => {
    const d = put(Q, credential(Q, O, { subject: sigOf(Q), object: sigOf(O) }));
    const r = await post('/relationships/credential/revoke', { session: await session(Q), holder: Q, credential: d, unilateral: 'subject', signatures: { subject: sigOf(Q) } });
    expect(r.status).toBe(200);
    expect(vaults.get(Q)!.size).toBe(2);
    expect(vaults.get(O)!.size).toBe(1);
  });
});


describe('relationship revocation binds the signed preview to a single generation', () => {
  const member = () => credential(Q, O, { subject: sigOf(Q), object: sigOf(O) });
  const preview = '/relationships/credential/revoke/preview';
  const submit = '/relationships/credential/revoke';
  const request = async () => ({ session: await session(Q), holder: Q, subject: Q, object: O, unilateral: 'subject' });

  it('requires selection when multiple kinds or generations share a pair', async () => {
    const input = await request();
    const stewardship = put(Q, { ...member(), kind: 'steward-of' });
    // The membership departure UI cannot revoke the only unrelated credential it finds.
    expect((await post(preview, input)).status).toBe(409);
    const membership = put(Q, member());
    expect((await post(preview, input)).status).toBe(409);
    const byKind = await post(preview, { ...input, kind: 'has-member' });
    expect(await byKind.json()).toMatchObject({ credential: membership, kind: 'has-member' });
    put(Q, { ...member(), issuedAt: '2026-12-02T00:00:00.000Z' });
    expect((await post(preview, { ...input, kind: 'has-member' })).status).toBe(409);
    expect((await post(preview, { ...input, kind: 'has-member', credential: stewardship })).status).toBe(404);
    expect((await post(preview, { ...input, credential: '0x00' })).status).toBe(400);
  });

  it('cannot redirect a signature to a later credential or change the signed time, even between preview and submit', async () => {
    const input = await request();
    const id = put(Q, member());
    const response = await post(preview, { ...input, credential: id });
    const pv = await response.json() as { credential: Hex; digest: Hex; revokedAt: string };
    expect(pv.credential).toBe(id);
    const newer = put(Q, { ...member(), issuedAt: '2026-12-02T00:00:00.000Z' });
    const signatures = { subject: sigOn(Q, pv.digest) };
    const command = { ...input, signatures, revokedAt: pv.revokedAt };
    expect((await post(submit, command)).status).toBe(400);
    expect((await post(submit, { ...command, credential: 'x' })).status).toBe(400);
    expect((await post(submit, { ...command, credential: newer })).status).toBe(403);
    expect((await post(submit, { ...command, credential: id, revokedAt:'2000-01-01T00:00:00.000Z' })).status).toBe(403);
    expect(vaults.get(O)!.size).toBe(0);
    expect((await post(submit, { ...command, credential: id })).status).toBe(200);
    for (const party of [Q,O]) {
      expect(vaults.get(party)!.get(relationshipRevocationRecordType(id))).toMatchObject({ credential: id });
      expect(vaults.get(party)!.has(relationshipRevocationRecordType(newer))).toBe(false);
    }
    expect(surveyed).toEqual([]);
  });

  it('refuses a substituted vault record, a voided copy, or an unverifiable signature at preview', async () => {
    const id = put(Q, member());
    const input = { ...await request(), credential: id };
    const key = relationshipCredentialRecordType(id);
    vaults.get(Q)!.set(key, { ...member(), kind:'chartered-under' });
    expect((await post(preview,input)).status).toBe(409);
    expect((await post(submit,{...input, signatures:{subject:sigOf(Q)}})).status).toBe(409);
    vaults.get(Q)!.set(key, { ...member(), voided:'failed shared write' });
    expect((await post(preview,input)).status).toBe(404);
    vaults.get(Q)!.set(key, { ...member(), signatures:{subject:sigOf(P),object:sigOf(O)} });
    expect((await post(preview,input)).status).toBe(403);
    expect(vaults.get(O)!.size).toBe(0);
  });
});
