// Spec 441 W6 / spec 448 §P — the interactions-session key holds seats (custodian of the estate's service agents,
// delegate of every session leaf), so no act of it may ask the key service for RAW_32_BYTE_DIGEST. Every act names its
// purpose per call, and each signature is still the one its verifier recovers. A fake key service records the purpose
// of every sign call and refuses RAW_32_BYTE_DIGEST, as the narrowed estate-runtime binding does.
import { withRealAudit } from './helpers/audit-store.js';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { hashMessage, recoverAddress, keccak256, toBytes, type Hex } from 'viem';
import { privateKeyToAccount, sign } from 'viem/accounts';
import app, { interactionsSessionAccount, interactionsSignPersonal, interactionsSignTypedHash, interactionsSignUserOp } from '../src/index.js';
import { signAsOrg } from '../src/consult-rail.js';
import { fetchKeyServicePolicy, resetKeyServicePolicyCache } from '../src/key-service-policy.js';
import { parseSessionWrappedSignature } from '@agenticprimitives/a2a';

const PK = `0x${'4b'.repeat(32)}` as Hex;
const KEY = privateKeyToAccount(PK);
const KEY_ID = '0198f0aa-0000-7000-8000-000000000001';
const BASE = 'https://kms.example.test';
const purposes: string[] = [];

const env = withRealAudit({
  CHAIN_ID: '34348',
  A2A_KMS_BACKEND: 'agentic-kms',
  AKCS_BASE_URL: BASE,
  AKCS_TENANT_ID: 'estate-a',
  AKCS_TOKEN: 'test-token',
  AKCS_INTERACTIONS_KEY_ID: KEY_ID,
}) as never;

const fakeKms = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input instanceof Request ? input.url : input);
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  if (url === `${BASE}/v1/keys/${KEY_ID}/public-key`) return json({ ethereumAddress: KEY.address, protectionLevel: 'CVM_WRAPPED' });
  if (url === `${BASE}/v1/keys/${KEY_ID}/sign`) {
    const raw = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init?.body);
    const body = JSON.parse(raw) as { digest: Hex; signingPurpose: string };
    purposes.push(body.signingPurpose);
    if (body.signingPurpose === 'RAW_32_BYTE_DIGEST') return json({ error: { code: 'SIGNING_PURPOSE_NOT_ALLOWED', message: 'signing purpose RAW_32_BYTE_DIGEST not allowed for caller' } }, 403);
    const signature = await sign({ hash: body.digest, privateKey: PK, to: 'hex' });
    return json({ signature, signatureEncoding: 'RSV_65', protectionLevel: 'CVM_WRAPPED', signerAddress: KEY.address, keyId: KEY_ID, keyVersion: 1 });
  }
  if (url === `${BASE}/v1/policy`) return json({ signer: '0x00000000000000000000000000000000000000aa', jws: 'h.p.s', policy: { type: 'akcs.caller-policy.v1', tenantId: 'estate-a' } });
  return json({ code: 'NOT_FOUND' }, 404);
};

beforeAll(() => { vi.stubGlobal('fetch', fakeKms); });
afterAll(() => { vi.unstubAllGlobals(); });

const D = keccak256(toBytes('a digest')) as Hex;
const last = () => purposes[purposes.length - 1];

describe('the interactions-session key names every act (spec 441 W6)', () => {
  it('an EIP-712 hash (a delegation, an invocation proof) is signed bare and labelled EIP712', async () => {
    const sig = await interactionsSignTypedHash(env, D);
    expect(last()).toBe('EIP712');
    expect((await recoverAddress({ hash: D, signature: sig })).toLowerCase()).toBe(KEY.address.toLowerCase());
  });

  it('an app-defined digest is signed as an EIP-191 message and labelled PERSONAL_SIGN_DIGEST', async () => {
    const sig = await interactionsSignPersonal(env, D);
    expect(last()).toBe('PERSONAL_SIGN_DIGEST');
    expect((await recoverAddress({ hash: hashMessage({ raw: D }), signature: sig })).toLowerCase()).toBe(KEY.address.toLowerCase());
  });

  it('a userOp hash is labelled ERC4337_USER_OPERATION and verifies as AgentAccount checks it (EIP-191 over the hash)', async () => {
    const sig = await interactionsSignUserOp(env, D);
    expect(last()).toBe('ERC4337_USER_OPERATION');
    expect((await recoverAddress({ hash: hashMessage({ raw: D }), signature: sig })).toLowerCase()).toBe(KEY.address.toLowerCase());
  });

  it('a session-wrapped rail signature is a personal-sign signature inside the wrapper', async () => {
    const wire = { delegator: '0x3D653CbAB0C99B1513439758eb2eAc2039caa6E1', delegate: KEY.address, authority: `0x${'ff'.repeat(32)}`, caveats: [], salt: '1', signature: `0x${'ab'.repeat(65)}` } as never;
    const wrapped = await signAsOrg(env, wire, D);
    expect(last()).toBe('PERSONAL_SIGN_DIGEST');
    const parsed = parseSessionWrappedSignature(wrapped)!;
    expect((await recoverAddress({ hash: hashMessage({ raw: D }), signature: parsed.sig })).toLowerCase()).toBe(KEY.address.toLowerCase());
  });

  it('the account itself signs messages and typed data under their own names, and a bare digest as RAW — which a narrowed binding refuses', async () => {
    const acct = await interactionsSessionAccount(env);
    await acct.signMessage({ message: 'hello' });
    expect(last()).toBe('PERSONAL_SIGN_DIGEST');
    await expect(acct.sign!({ hash: D })).rejects.toThrow();
    expect(last()).toBe('RAW_32_BYTE_DIGEST');
  });

  it('no act above asked for RAW_32_BYTE_DIGEST or EIP7702_AUTHORIZATION except the deliberate bare-digest probe', () => {
    expect(purposes.filter((p) => p === 'RAW_32_BYTE_DIGEST')).toHaveLength(1);
    expect(purposes).not.toContain('EIP7702_AUTHORIZATION');
  });

  it('the peer attestation is RETIRED on a key-service estate: 410 with the reason, before anything is signed', async () => {
    const before = purposes.length;
    const r = await app.fetch(new Request('https://a2a.example.test/peer-attest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nonce: 'n-12345678', audience: 'https://x.test' }) }), env);
    expect(r.status).toBe(410);
    const b = (await r.json()) as { error: string; detail: string };
    expect(b.error).toBe('attestation_retired');
    expect(b.detail).toMatch(/raw 32-byte digest/);
    expect(r.headers.get('access-control-allow-origin')).toBe('*');
    expect(purposes.length).toBe(before);
  });
});

describe('the key service policy is passed through unchanged', () => {
  it('fetches the tenant statement with the runtime caller and serves it at /key-service/policy', async () => {
    resetKeyServicePolicyCache();
    const direct = await fetchKeyServicePolicy(env as never);
    expect(direct?.jws).toBe('h.p.s');
    const r = await app.fetch(new Request('https://a2a.example.test/key-service/policy'), env);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { signer: string }).signer).toBe('0x00000000000000000000000000000000000000aa');
  });

  it('is absent off agentic-kms', async () => {
    resetKeyServicePolicyCache();
    expect(await fetchKeyServicePolicy({ A2A_KMS_BACKEND: 'local-aes' })).toBeNull();
  });
});
