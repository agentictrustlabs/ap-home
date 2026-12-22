// THE TOWN'S PAYMASTER SIGNS THROUGH ITS CHAIN GATEWAY (ERC-7677; @ap-home/shared/paymaster-service). With the town's
// paymaster out of dev mode, an op without the gateway's signature is refused on chain, so every op this runtime builds
// must carry it once PAYMASTER_SERVICE=chain-gateway — and none may when the setting is unset (one mechanism, ADR-0013).
//
// The fake gateway answers `pm_getPaymasterData` the way ap-town's chain gateway does (ap-town #38): it rebuilds the
// operation from the ERC-7677 fields, computes `SmartAgentPaymaster.getHash` (generation 5, via the package's mirror
// `computeVerifyingPaymasterHash`) and signs its EIP-191 wrap with the town's key. Each test then checks the signature
// against the hash of the op AS BUILT, which is what the contract recovers.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AgentAccountClient, entryPointAbi, packGasLimits, type PackedUserOperation } from '@agenticprimitives/agent-account';
import { concat, encodeAbiParameters, keccak256, recoverMessageAddress, toFunctionSelector, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  BROWSER_SIGNED_CONTEXT, BROWSER_SIGNED_VALIDITY_S, PaymasterServiceConfigError, PaymasterServiceError, erc7677PaymasterSource, paymasterServiceOf, redactUrl,
  sponsorUserOperation, withPaymasterService, type PaymasterDataSource,
} from '@ap-home/shared/paymaster-service';
import app, { accountClient, paymasterSignaturesOf } from '../src/index.js';
import { rpcProxyCheck } from '../src/rpc-proxy.js';

const CHAIN = 84532;
const TOKEN = 'estate-write-token-123';
const RPC = `https://chain.example.test/?k=${TOKEN}`;
const PAYMASTER = ('0x' + '1'.repeat(40)) as Address;
const ENTRY_POINT = ('0x' + '3'.repeat(40)) as Address;
const FACTORY = ('0x' + '9'.repeat(40)) as Address;
const SENDER = ('0x' + '61'.repeat(20)) as Address;
const TOWN_KEY = privateKeyToAccount(('0x' + '7a'.repeat(32)) as Hex); // the town's paymaster signer, in the fake gateway
const GET_USER_OP_HASH = toFunctionSelector(entryPointAbi.find((f) => (f as { name?: string }).name === 'getUserOpHash') as never);

type Rpc = { id: number; method: string; params: unknown[] };
const BLOCK = { number: '0x10', hash: '0x' + '0'.repeat(64), parentHash: '0x' + '0'.repeat(64), timestamp: '0x1', baseFeePerGas: '0x3b9aca00', gasLimit: '0x1c9c380', gasUsed: '0x0', transactions: [], uncles: [], logsBloom: '0x' + '0'.repeat(512), miner: '0x' + '0'.repeat(40), difficulty: '0x0', extraData: '0x', nonce: '0x0000000000000000', sha3Uncles: '0x' + '0'.repeat(64), stateRoot: '0x' + '0'.repeat(64), transactionsRoot: '0x' + '0'.repeat(64), receiptsRoot: '0x' + '0'.repeat(64), size: '0x0', mixHash: '0x' + '0'.repeat(64), totalDifficulty: '0x0' };

/** ap-town #38's answer, faithfully enough: v0.7 fields in, paymaster ‖ validUntil ‖ validAfter ‖ sig out. */
async function gatewayAnswer(params: unknown[], o: { paymaster?: Address } = {}): Promise<Record<string, unknown>> {
  const [op, ep, chainId] = params as [Record<string, Hex | undefined>, string, string];
  if (ep.toLowerCase() !== ENTRY_POINT.toLowerCase() || Number(BigInt(chainId)) !== CHAIN) throw new Error('wrong entry point / chain');
  const pmVerificationGas = op.paymasterVerificationGasLimit ? BigInt(op.paymasterVerificationGasLimit) : 50_000n;
  const pmPostOpGas = op.paymasterPostOpGasLimit ? BigInt(op.paymasterPostOpGasLimit) : 0n;
  const validUntil = 1_900_000_000; const validAfter = 0;
  const hash = AgentAccountClient.computeVerifyingPaymasterHash({
    userOp: {
      sender: op.sender as Address, nonce: BigInt(op.nonce!), initCode: op.factory ? concat([op.factory, op.factoryData ?? '0x']) : '0x', callData: op.callData!,
      accountGasLimits: packGasLimits(BigInt(op.verificationGasLimit!), BigInt(op.callGasLimit!)), preVerificationGas: BigInt(op.preVerificationGas!),
      gasFees: packGasLimits(BigInt(op.maxPriorityFeePerGas!), BigInt(op.maxFeePerGas!)),
    },
    paymaster: o.paymaster ?? PAYMASTER, chainId: CHAIN, entryPoint: ENTRY_POINT, validUntil, validAfter,
    paymasterGasLimits: { verificationGasLimit: pmVerificationGas, postOpGasLimit: pmPostOpGas }, generation: 5,
  });
  const sig = await TOWN_KEY.signMessage({ message: { raw: hash } });
  const six = (n: number) => ('0x' + n.toString(16).padStart(12, '0')) as Hex;
  return { paymaster: o.paymaster ?? PAYMASTER, paymasterData: concat([six(validUntil), six(validAfter), sig]), paymasterVerificationGasLimit: '0x' + pmVerificationGas.toString(16), paymasterPostOpGasLimit: '0x' + pmPostOpGas.toString(16) };
}

/** What the contract checks: the signature in `paymasterAndData` recovers, over the op's own getHash, to the town key. */
async function townSigned(op: PackedUserOperation): Promise<boolean> {
  const pmd = op.paymasterAndData;
  if (pmd.length !== 2 + 2 * (52 + 12 + 65)) return false;
  const validUntil = Number(BigInt('0x' + pmd.slice(106, 118)));
  const validAfter = Number(BigInt('0x' + pmd.slice(118, 130)));
  const hash = AgentAccountClient.computeVerifyingPaymasterHash({
    userOp: { sender: op.sender, nonce: BigInt(op.nonce), initCode: op.initCode, callData: op.callData, accountGasLimits: op.accountGasLimits, preVerificationGas: BigInt(op.preVerificationGas), gasFees: op.gasFees },
    paymaster: ('0x' + pmd.slice(2, 42)) as Address, chainId: CHAIN, entryPoint: ENTRY_POINT, validUntil, validAfter,
    paymasterGasLimits: { verificationGasLimit: BigInt('0x' + pmd.slice(42, 74)), postOpGasLimit: BigInt('0x' + pmd.slice(74, 106)) }, generation: 5,
  });
  return (await recoverMessageAddress({ message: { raw: hash }, signature: ('0x' + pmd.slice(130)) as Hex })).toLowerCase() === TOWN_KEY.address.toLowerCase();
}

// The chain and the town gateway behind one URL, as on a town: reads, the EntryPoint's hash, and pm_getPaymasterData.
let seen: Array<{ url: string; method: string }> = [];
let hashed: Hex[] = [];
let gateway: (params: unknown[]) => Promise<unknown> = (p) => gatewayAnswer(p);
let jwks: unknown = { keys: [] };
let restore: () => void;
beforeEach(() => {
  seen = []; hashed = []; gateway = (p) => gatewayAnswer(p);
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === 'string' || input instanceof URL ? input : (input as Request).url);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('jwks')) return json(jwks);
    const one = async (x: Rpc) => {
      seen.push({ url, method: x.method });
      const ok = (result: unknown) => ({ jsonrpc: '2.0', id: x.id, result });
      if (x.method === 'pm_getPaymasterData') {
        try { return ok(await gateway(x.params)); } catch (e) { return { jsonrpc: '2.0', id: x.id, error: { code: -32602, message: (e as Error).message } }; }
      }
      if (x.method === 'eth_call') {
        const data = String((x.params[0] as { data?: string; input?: string }).data ?? (x.params[0] as { input?: string }).input ?? '');
        if (data.startsWith(toFunctionSelector('hasPasskey(bytes32)'))) {
          const target = (x.params[0] as { to: string }).to.toLowerCase();
          const bound = target === PERSON && data.slice(10) === PASSKEY.slice(2) && x.params[1] === 'latest';
          return ok(encodeAbiParameters([{ type: 'bool' }], [bound]));
        }
        // EntryPoint.getUserOpHash: a hash of exactly the op asked about, so a stale hash shows.
        if (data.startsWith(GET_USER_OP_HASH)) { const h = keccak256(data as Hex); hashed.push(h); return ok(h); }
        return ok(encodeAbiParameters([{ type: 'address' }], [SENDER])); // the factory's counterfactual address; nonce reads as a small number
      }
      if (x.method === 'eth_estimateGas') return ok('0x10000');
      if (x.method === 'eth_getBlockByNumber') return ok(BLOCK);
      if (x.method === 'eth_chainId') return ok(`0x${CHAIN.toString(16)}`);
      return { jsonrpc: '2.0', id: x.id, error: { code: -32000, message: `not in this test: ${x.method}` } };
    };
    const m = JSON.parse(String(init?.body ?? '{}'));
    return json(Array.isArray(m) ? await Promise.all(m.map(one)) : await one(m));
  }) as typeof fetch;
  restore = () => { globalThis.fetch = original; };
});
afterEach(() => restore());

const PASSKEY = '0x' + 'a1'.repeat(32); const PERSON = '0x2222222222222222222222222222222222222222';
const runtimeEnv = (over: Record<string, unknown> = {}) => ({ CHAIN_ID: String(CHAIN), RPC_URL: RPC, PAYMASTER, ENTRY_POINT, AGENT_ACCOUNT_FACTORY: FACTORY, ...over }) as never;
const pmCalls = () => seen.filter((s) => s.method.startsWith('pm_'));

describe('the setting (PAYMASTER_SERVICE): one mechanism, said explicitly', () => {
  it('unset is no service; "chain-gateway" is the gateway; both mechanisms at once, or an unknown one, is refused', () => {
    expect(paymasterServiceOf({})).toBeNull();
    expect(paymasterServiceOf({ PAYMASTER_SERVICE: ' ' })).toBeNull();
    expect(paymasterServiceOf({ PAYMASTER_SERVICE: 'chain-gateway' })).toBe('chain-gateway');
    expect(() => paymasterServiceOf({ PAYMASTER_SERVICE: 'chain-gateway', PAYMASTER_VERIFYING_SIGNER: TOWN_KEY.address })).toThrow(PaymasterServiceConfigError);
    expect(() => paymasterServiceOf({ PAYMASTER_SERVICE: 'https://pm.example.test' })).toThrow(/not a paymaster service/);
  });
  it('/paymaster/status says who signs, for the operator checking every estate before dev mode goes off', () => {
    expect(paymasterSignaturesOf({})).toBe('none');
    expect(paymasterSignaturesOf({ PAYMASTER_VERIFYING_SIGNER: TOWN_KEY.address })).toBe('relayer');
    expect(paymasterSignaturesOf({ PAYMASTER_SERVICE: 'chain-gateway' })).toBe('chain-gateway');
    expect(paymasterSignaturesOf({ PAYMASTER_SERVICE: 'chain-gateway', PAYMASTER_VERIFYING_SIGNER: TOWN_KEY.address })).toBe('misconfigured');
  });
});

describe('the runtime\'s one build path (accountClient) under each setting', () => {
  it('chain-gateway: a call op carries the town gateway\'s signature over the op as built, asked with the estate\'s own RPC token, and its hash is the final op\'s', async () => {
    const built = await accountClient(runtimeEnv({ PAYMASTER_SERVICE: 'chain-gateway' })).buildCallUserOp({ sender: SENDER, callData: '0x1234', paymaster: PAYMASTER, callGasLimit: 100_000n });
    expect(await townSigned(built.userOp)).toBe(true);
    expect(pmCalls()).toEqual([{ url: RPC, method: 'pm_getPaymasterData' }]); // the RPC URL, token and all: no new secret
    expect(built.userOpHash).toBe(hashed.at(-1)); // re-hashed after the paymaster data went in
    expect(hashed).toHaveLength(2);
    expect(built.userOp.signature).toBe('0x');
  });
  it('chain-gateway: a deploy op sends the factory and its data as ERC-7677 asks, and is town-signed', async () => {
    const built = await accountClient(runtimeEnv({ PAYMASTER_SERVICE: 'chain-gateway' })).buildDeployUserOpForAgentAccount({ spec: { custodians: [TOWN_KEY.address], salt: 0n }, paymaster: PAYMASTER });
    expect(built.userOp.initCode.toLowerCase().startsWith(FACTORY)).toBe(true);
    expect(await townSigned(built.userOp)).toBe(true);
    expect(built.userOpHash).toBe(hashed.at(-1));
  });
  it('unset: the builders are the package\'s own — no paymaster service is asked, the op names the paymaster only', async () => {
    const client = accountClient(runtimeEnv());
    expect(Object.prototype.hasOwnProperty.call(client, 'buildCallUserOp')).toBe(false);
    const built = await client.buildCallUserOp({ sender: SENDER, callData: '0x1234', paymaster: PAYMASTER, callGasLimit: 100_000n });
    expect(built.userOp.paymasterAndData.length).toBe(2 + 2 * 52);
    expect(pmCalls()).toEqual([]);
  });
  it('an op a person signs in the browser asks the gateway for an hour; one the runtime sends at once asks for nothing', async () => {
    const contexts: unknown[] = [];
    gateway = (p) => { contexts.push(p[3]); return gatewayAnswer(p); };
    expect(BROWSER_SIGNED_VALIDITY_S).toBe(3600); // the gateway's cap (ap-town chain-gateway MAX_VALIDITY_S)
    const env = runtimeEnv({ PAYMASTER_SERVICE: 'chain-gateway' });
    const browser = await accountClient(env, { signedInBrowser: true }).buildCallUserOp({ sender: SENDER, callData: '0x1234', paymaster: PAYMASTER, callGasLimit: 100_000n });
    expect(await townSigned(browser.userOp)).toBe(true);
    await accountClient(env, { signedInBrowser: true }).buildDeployUserOpForAgentAccount({ spec: { custodians: [TOWN_KEY.address], salt: 0n }, paymaster: PAYMASTER });
    await accountClient(env).buildCallUserOp({ sender: SENDER, callData: '0x1234', paymaster: PAYMASTER, callGasLimit: 100_000n });
    expect(contexts).toEqual([{ validitySeconds: 3600 }, { validitySeconds: 3600 }, null]); // viem sends null: the gateway's ten minutes
    expect(BROWSER_SIGNED_CONTEXT).toEqual({ validitySeconds: 3600 });
  });
  it('both mechanisms set: nothing is built', () => {
    expect(() => accountClient(runtimeEnv({ PAYMASTER_SERVICE: 'chain-gateway', PAYMASTER_VERIFYING_SIGNER: TOWN_KEY.address }))).toThrow(PaymasterServiceConfigError);
  });
  it('a gateway refusal is the answer: nothing falls back, and the token is not in what is said', async () => {
    gateway = async () => { throw new Error(`this app token may not send transactions (${RPC})`); };
    const err = await accountClient(runtimeEnv({ PAYMASTER_SERVICE: 'chain-gateway' })).buildCallUserOp({ sender: SENDER, callData: '0x1234', paymaster: PAYMASTER, callGasLimit: 100_000n }).catch((e) => e);
    expect(err).toBeInstanceOf(PaymasterServiceError);
    expect(String(err.message)).toMatch(/did not sponsor/);
    expect(String(err.message)).not.toContain(TOKEN);
    expect(pmCalls()).toHaveLength(1);
  });
});

describe('a Home ceremony\'s op is built here, so it is sponsored here (/session/deploy)', () => {
  const ORIGIN = 'https://app.example.test'; const ISS = 'https://home.example.test'; const KID = 'k1';
  const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const kv = () => { const m = new Map<string, string>(); return { get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => { m.set(k, v); } }; };
  it('the deploy op handed to the browser to sign already carries the town\'s paymaster signature', async () => {
    const contexts: unknown[] = [];
    gateway = (p) => { contexts.push(p[3]); return gatewayAnswer(p); };
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: KID, alg: 'ES256', use: 'sig' }] };
    const now = Math.floor(Date.now() / 1000); const enc = new TextEncoder();
    const claims = { iss: ISS, aud: 'demo-sso', sub: `eip155:${CHAIN}:${PERSON}`, iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { kind: 'passkey', id: PASSKEY, assurance: 'onchain-confirmed', role: 'custody-grade' } };
    const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'agent-session+jwt' })))}.${b64url(enc.encode(JSON.stringify(claims)))}`;
    const session = `${si}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, enc.encode(si))))}`;
    const e = runtimeEnv({ PAYMASTER_SERVICE: 'chain-gateway', ALLOWED_ORIGINS: ORIGIN, CSRF_SECRET: 'ab'.repeat(32), BROKER_ISS: ISS, BROKER_JWKS_URL: `${ISS}/jwks`, DEMO_SSO_AUD: 'demo-sso', A2A_KMS_BACKEND: 'local-aes', A2A_ALLOW_LOCAL_AES: 'true', A2A_CUSTODY_ROOT_KEY: 'ab'.repeat(32), BRIDGE_NONCES: kv(), SIGNUP_DEPLOY_DAILY_QUOTA: '1' });
    const t = await app.fetch(new Request('https://a2a.example.test/auth/csrf', { headers: { origin: ORIGIN } }), e);
    const token = ((await t.json().catch(() => ({}))) as { token?: string }).token ?? '';
    const cookie = (t.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const res = await app.fetch(new Request('https://a2a.example.test/session/deploy', { method: 'POST', headers: { origin: ORIGIN, cookie, 'x-csrf-token': token, 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7' }, body: JSON.stringify({ passkey: { credentialIdDigest: PASSKEY, pubKeyX: '1', pubKeyY: '2', rpIdHash: '0x' + 'cd'.repeat(32) }, session }) }), e);
    const body = (await res.json()) as { userOp?: Record<string, string>; userOpHash?: Hex };
    expect(res.status, JSON.stringify(body)).toBe(200);
    const op = { ...body.userOp, nonce: BigInt(body.userOp!.nonce!), preVerificationGas: BigInt(body.userOp!.preVerificationGas!) } as unknown as PackedUserOperation;
    expect(await townSigned(op)).toBe(true);
    expect(body.userOpHash).toBe(hashed.at(-1));
    expect(pmCalls()).toEqual([{ url: RPC, method: 'pm_getPaymasterData' }]);
    expect(contexts).toEqual([{ validitySeconds: 3600 }]); // signed in the browser: good for an hour, not ten minutes
  });
});

describe('the browser cannot borrow the runtime\'s token for a sponsorship', () => {
  it('/rpc refuses the ERC-7677 methods', () => {
    for (const method of ['pm_getPaymasterData', 'pm_getPaymasterStubData']) {
      expect('refused' in rpcProxyCheck(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] }))).toBe(true);
    }
  });
});

describe('sponsorUserOperation / withPaymasterService (the bridge until agent-account carries it)', () => {
  const op = (pmd: Hex = concat([PAYMASTER, ('0x' + (50_000).toString(16).padStart(32, '0')) as Hex, ('0x' + '0'.repeat(32)) as Hex])): PackedUserOperation => ({
    sender: SENDER, nonce: 7n, initCode: '0x', callData: '0xabcd', accountGasLimits: packGasLimits(500_000n, 100_000n), preVerificationGas: 60_000n,
    gasFees: packGasLimits(100_000_000n, 1_200_000_000n), paymasterAndData: pmd, signature: '0x',
  });
  const source = (answer: (p: unknown[]) => Promise<Record<string, unknown>>): PaymasterDataSource => erc7677PaymasterSource('https://gw.example.test/?k=t0k3n', (async (_u: unknown, init?: RequestInit) => {
    const m = JSON.parse(String(init?.body)); return new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: await answer(m.params) }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch);
  const o = { chainId: CHAIN, entryPoint: ENTRY_POINT, paymaster: PAYMASTER };

  it('asks for exactly the op (v0.7 fields, the gas limits it names) and packs the answer', async () => {
    let asked: Record<string, string> = {};
    const out = await sponsorUserOperation(op(), { ...o, source: source(async (p) => { asked = p[0] as Record<string, string>; return gatewayAnswer(p); }) });
    expect(asked).toMatchObject({ sender: SENDER, nonce: '0x7', callData: '0xabcd', verificationGasLimit: '0x7a120', callGasLimit: '0x186a0', preVerificationGas: '0xea60', maxPriorityFeePerGas: '0x5f5e100', maxFeePerGas: '0x47868c00', paymasterVerificationGasLimit: '0xc350', paymasterPostOpGasLimit: '0x0' });
    expect(asked.factory).toBeUndefined();
    expect(await townSigned(out)).toBe(true);
  });
  it('refuses an answer for another paymaster, a v0.6 answer, and an op already carrying paymaster data or naming another paymaster', async () => {
    const other = ('0x' + '4'.repeat(40)) as Address;
    await expect(sponsorUserOperation(op(), { ...o, source: source((p) => gatewayAnswer(p, { paymaster: other })) })).rejects.toThrow(/answered for/);
    await expect(sponsorUserOperation(op(), { ...o, source: source(async () => ({ paymasterAndData: '0x' + '11'.repeat(20) })) })).rejects.toThrow(/v0.6/);
    await expect(sponsorUserOperation(op(concat([op().paymasterAndData, '0x' + 'ab'.repeat(77) as Hex])), { ...o, source: source(gatewayAnswer) })).rejects.toThrow(/no paymaster data yet/);
    await expect(sponsorUserOperation(op(concat([other, ('0x' + '0'.repeat(64)) as Hex])), { ...o, source: source(gatewayAnswer) })).rejects.toThrow(/another paymaster/);
  });
  it('the service\'s own gas limits are the ones packed (it signed over them)', async () => {
    const out = await sponsorUserOperation(op(), { ...o, source: source(async (p) => ({ ...(await gatewayAnswer(p)), paymasterVerificationGasLimit: '0x1' })) });
    expect(BigInt('0x' + out.paymasterAndData.slice(42, 74))).toBe(1n);
  });
  it('wraps both builders in place (buildUserOp too), refuses a second signer, and leaves a client alone when unset', async () => {
    const calls: string[] = [];
    const fake = {
      async buildCallUserOp(_: Record<string, unknown>) { calls.push('call'); return { userOp: op(), userOpHash: '0xstale' as Hex, sender: SENDER }; },
      async buildDeployUserOpForAgentAccount(_: Record<string, unknown>) { calls.push('deploy'); return { userOp: op(), userOpHash: '0xstale' as Hex, sender: SENDER }; },
      async buildUserOp(p: Record<string, unknown>) { return this.buildCallUserOp(p); },
    };
    const same = withPaymasterService({ ...fake }, { setting: null, rpcUrl: RPC, chainId: CHAIN, entryPoint: ENTRY_POINT });
    expect((await same.buildCallUserOp({ paymaster: PAYMASTER })).userOpHash).toBe('0xstale');
    const c = withPaymasterService(fake, { setting: 'chain-gateway', rpcUrl: RPC, chainId: CHAIN, entryPoint: ENTRY_POINT, source: source(gatewayAnswer), hashOf: async () => '0xfresh' as Hex });
    for (const b of [await c.buildCallUserOp({ paymaster: PAYMASTER }), await c.buildDeployUserOpForAgentAccount({ paymaster: PAYMASTER }), await c.buildUserOp({ paymaster: PAYMASTER })]) {
      expect(b.userOpHash).toBe('0xfresh');
      expect(await townSigned(b.userOp)).toBe(true);
    }
    await expect(c.buildCallUserOp({ paymaster: PAYMASTER, verifyingPaymaster: { signFn: async () => '0x' } })).rejects.toThrow(PaymasterServiceConfigError);
    expect(calls).toEqual(['call' /* the unset client's own */, 'call', 'deploy', 'call' /* buildUserOp → buildCallUserOp */]); // the refused one built nothing
  });
  it('redacts the gateway URL and any token from what an error says', () => {
    expect(redactUrl(`failed: https://gw.example.test/?k=t0k3n body`, 'https://gw.example.test/?k=t0k3n')).toBe('failed: <chain gateway> body');
    expect(redactUrl('POST https://x.test/rpc?k=abc&x=1', '')).toBe('POST https://x.test/rpc?k=<redacted>&x=1');
  });
});

describe('every op the runtime builds goes through the one build path', () => {
  it('each builder call in src is on accountClient(env) — the client the setting switches — and no other client builds an op', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const dir = join(__dirname, '../src');
    const files = readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    const sites: string[] = [];
    const browserSigned: string[] = [];
    for (const f of files) {
      const src = readFileSync(join(dir, f), 'utf8');
      for (const m of src.matchAll(/([A-Za-z_$][\w$]*(?:\([^()]*\))?)\.(buildCallUserOp|buildDeployUserOpForAgentAccount|buildUserOp)\(/g)) {
        sites.push(`${f}:${m[2]}`);
        // `acct` is `const acct = accountClient(env)` (the Commons pass purse); anything else is a client the setting misses.
        expect(/^accountClient\((c\.)?env(, \{ signedInBrowser: true \})?\)$|^acct$/.test(m[1]!), `${f}: ${m[0]}`).toBe(true);
        if (m[1]!.includes('signedInBrowser')) browserSigned.push(`${f}:${m[2]}`);
        if (m[1] === 'acct') expect(src).toMatch(/const acct = accountClient\(env\);/);
      }
      // The one other client in src only checks an address; it never builds.
      const others = [...src.matchAll(/new AgentAccountClient\(/g)].length;
      if (f === 'index.ts') expect(others).toBe(2); else expect(others, f).toBe(0);
    }
    expect(sites.length).toBeGreaterThanOrEqual(12);
    // The ops handed back for a person to sign in the browser — the harness approval, a team's genesis, /session/deploy
    // and /account/build-call-userop — ask the gateway for an hour; every other op is signed and sent by the runtime.
    expect(browserSigned).toEqual(['index.ts:buildCallUserOp', 'index.ts:buildDeployUserOpForAgentAccount', 'index.ts:buildDeployUserOpForAgentAccount', 'index.ts:buildCallUserOp']);
  });
});
