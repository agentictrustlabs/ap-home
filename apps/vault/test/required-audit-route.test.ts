// The route, not only the helper: a required audit that cannot be stored refuses the sensitive read at /tools/get_pii
// and /tools/get_org_sensitive, and nothing is decrypted (audit H-6; spec 448 rule 7). The vault key and the key-release
// decision are stood in (they are not under test); the D1 store refuses exactly the `key_release.approved` row, so every
// other audit the request writes (the authenticated-call row among them) still lands — the refusal can only come from
// the release gate in `readSensitive`.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount, sign } from 'viem/accounts';
import { recoverAddress, serializeSignature, type Hex } from 'viem';
import { buildCaveat, buildMcpToolScopeCaveat, encodeTimestampTerms, hashDelegation, mintDelegationToken, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';
import { generateServiceMac, bodyDigestHex } from '@agenticprimitives/mcp-runtime';
import { buildMacProvider } from '@agenticprimitives/key-custody';
import { migratedD1, d1Available } from './support/d1.js';

// A confirmed read on the test's chain, now (spec 450: the observation cache serves only evidence of its own chain
// and within its age; aims-w2 H1 routes the vault's signature read through that cache).
const ev = () => ({ chainId: 34348, blockNumber: 1n, blockHash: `0x${'1'.repeat(64)}`, observedAt: Date.now(), source: 'test-stub' });
vi.mock('@agenticprimitives/chain-state', async (orig) => ({ ...(await orig<object>()), createChainAuthorityReader: () => ({
  chainId: 34348,
  async verifySmartAgentSignature(i: { signer: Hex; digest: Hex; signature: Hex }) {
    const who = await recoverAddress({ hash: i.digest, signature: i.signature }).catch(() => '0x');
    return { valid: who.toLowerCase() === i.signer.toLowerCase(), deployed: true, evidence: ev() };
  },
  async isDelegationRevoked() { return { revoked: false, evidence: ev() }; },
  async isSessionDelegationAccepted() { return { accepted: true, evidence: ev() }; },
  async readCustodyEpoch() { return { codeClass: 'contract', custodyEpoch: 1n, evidence: ev() }; },
}) }));
vi.mock('@agenticprimitives/chain-state-viem', async (orig) => ({ ...(await orig<object>()), createViemChainProvider: () => ({}) }));
const decrypted: string[] = [];
vi.mock('../src/vault-key', async (orig) => ({
  ...(await orig<object>()),
  resolvePersonVault: async () => ({ authorization: {}, binding: {}, vault: { read: async (r: { resource: string }) => { decrypted.push(r.resource); return { data: { full_name: 'x' } }; } } }),
}));
vi.mock('../src/kas', async (orig) => ({ ...(await orig<object>()), authorizeDecrypt: async () => ({ decision: 'allow', releasedFields: undefined, grantId: 'g', jti: 'j' }) }));

const CHAIN = 34348;
const DM = '0x3BBeCcC7a52E1CE04a3BF7E7404D3BCBF566C490' as const;
const AUD = 'urn:mcp:server:person';
const MAC_SECRET = '11'.repeat(32);
const ownerKey = generatePrivateKey();
const owner = privateKeyToAccount(ownerKey);
const session = privateKeyToAccount(generatePrivateKey());

async function tokenFor(tool: string): Promise<string> {
  const d: Delegation = { delegator: owner.address, delegate: session.address, authority: ROOT_AUTHORITY, caveats: [buildCaveat('0x5A11D8ff4E5Ef341c66C98dFD2441b5858d8e293', encodeTimestampTerms(0, Math.floor(Date.now() / 1000) + 3600)), buildMcpToolScopeCaveat([tool])], salt: BigInt(Math.floor(Math.random() * 1e9)), signature: '0x' };
  const signed = { ...d, signature: serializeSignature(await sign({ hash: hashDelegation(d, CHAIN, DM), privateKey: ownerKey })) };
  return (await mintDelegationToken({ iss: 't', aud: AUD, sub: owner.address, delegation: signed, sessionKeyAddress: session.address, ttlSeconds: 300, usageLimit: 10 } as never, (message: string) => session.signMessage({ message }))).token;
}

let env: Record<string, unknown>;
let sqlite: ReturnType<typeof migratedD1>['sqlite'];
beforeEach(() => {
  decrypted.length = 0;
  const d = migratedD1();
  sqlite = d.sqlite;
  env = {
    DB: d.db, MCP_AUDIENCE: AUD, A2A_MAC_SECRET: MAC_SECRET, CHAIN_ID: String(CHAIN), RPC_URL: 'http://rpc.invalid',
    DELEGATION_MANAGER: DM, UNIVERSAL_SIGNATURE_VALIDATOR: '0x00000000000000000000000000000000000000f1',
    TIMESTAMP_ENFORCER: '0x5A11D8ff4E5Ef341c66C98dFD2441b5858d8e293', VALUE_ENFORCER: '0x147Bfc8736cC01566896442dac46499987C21E0d',
    ALLOWED_TARGETS_ENFORCER: '0x8421F81d4F5f7f64F2e518d8b2a12ef4C1d11088', ALLOWED_METHODS_ENFORCER: '0x2d1C7730D29Ba8aEE1D02f59eF0BBE88b439560e',
  };
});
async function post(tool: string) {
  vi.resetModules();
  const app = (await import('../src/index.js')).default as { fetch: (r: Request, e: never) => Promise<Response> };
  const raw = JSON.stringify({ token: await tokenFor(tool), args: {} });
  const mac = await generateServiceMac({
    ctx: { audience: AUD, service: 'a2a-to-mcp', route: tool, bodyDigest: bodyDigestHex(raw) },
    provider: buildMacProvider(AUD, { backend: 'local-aes', config: { sessionSecretHex: MAC_SECRET } }),
  });
  const r = await app.fetch(new Request(`https://mcp.test/tools/${tool}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-A2A-Mac': mac.mac, 'X-A2A-Mac-Nonce': mac.nonce, 'X-A2A-Mac-Timestamp': mac.timestamp, 'X-A2A-Mac-Key-Id': mac.keyId },
    body: raw,
  }), env as never);
  return (await r.json().catch(() => ({}))) as Record<string, unknown>;
}

describe.skipIf(!d1Available)('the sensitive-read route refuses when its required audit cannot be stored (audit H-6)', () => {
  it.each(['get_pii', 'get_org_sensitive'])('/tools/%s answers audit_required_failed and decrypts nothing (audit H-6)', async (tool) => {
    sqlite.exec(`CREATE TRIGGER refuse_release BEFORE INSERT ON audit_events WHEN NEW.action = 'key_release.approved' BEGIN SELECT RAISE(ABORT, 'D1_ERROR: disk full'); END;`);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = await post(tool);
    quiet.mockRestore();
    expect(out).toMatchObject({ ok: false, error: 'audit_required_failed' });
    expect(decrypted).toEqual([]);
  });

  it.each(['get_pii', 'get_org_sensitive'])('/tools/%s serves once the release is recorded (control)', async (tool) => {
    const out = await post(tool);
    expect(out.ok).toBe(true);
    expect(decrypted).toHaveLength(1);
  });
});
