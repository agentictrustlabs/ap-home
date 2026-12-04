// AIMS M5 (spec 450 §8.3), the VAULT's boundaries: a unique marker planted in each credential-bearing position the vault
// handles must never appear in a response body or error text, in anything the Worker writes to the console, or in an
// audit row. Exact-match needles (ap-town's `@ap-town/redact` boundary method), never a prefix rule.
// Positions: the delegation token on a /tools call (a real signed one, and a malformed one carrying a marker), the
// service-MAC secret, the vault key material stand-ins (DEMO_VAULT_LOCAL_KEK_SECRET, GCP_SERVICE_ACCOUNT_JSON), the
// chain gateway key in RPC_URL (`?k=`). Real: the Worker (`src/index.ts`) and everything under it — the chain reads go
// to an unreachable RPC so the error paths run for real; the D1 schema over node:sqlite.
// NEGATIVE TWIN per needle: the needle is searchable — planted on purpose into a channel we watch, it is found.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount, sign } from 'viem/accounts';
import { serializeSignature } from 'viem';
import { buildCaveat, buildMcpToolScopeCaveat, encodeTimestampTerms, hashDelegation, mintDelegationToken, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';
import { generateServiceMac, bodyDigestHex } from '@agenticprimitives/mcp-runtime';
import { buildMacProvider } from '@agenticprimitives/key-custody';
import { migratedD1, d1Available } from './support/d1.js';

const CHAIN = 34348;
const DM = '0x3BBeCcC7a52E1CE04a3BF7E7404D3BCBF566C490' as const;
const AUD = 'urn:mcp:server:person';
const M = {
  mac: 'c0ffee5ec2e7'.repeat(5) + 'c0ffee5e',           // 64 hex: the service-MAC secret
  kek: 'M5KEKMARKER7f3a9b2c41d6e8f0a1b2c3d4e5f60718',    // the local KEK secret stand-in
  gcp: 'M5GCPMARKER{"private_key":"-----BEGIN PRIVATE KEY-----M5GCPKEYBODY91c2"}', // a malformed service-account JSON
  rpc: 'M5RPCKEYMARKER5d1e2f3a4b',                         // the chain gateway key in RPC_URL
  badToken: 'M5BADTOKENMARKER.eyJhbGciOiJub25lIn0.M5BADTOKENSIG77',
};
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
let consoleText: string[] = [];
const spies: Array<{ mockRestore(): void }> = [];
beforeEach(() => {
  const d = migratedD1();
  sqlite = d.sqlite;
  env = {
    DB: d.db, MCP_AUDIENCE: AUD, A2A_MAC_SECRET: M.mac, CHAIN_ID: String(CHAIN), RPC_URL: `http://127.0.0.1:9/rpc?k=${M.rpc}`,
    DELEGATION_MANAGER: DM, UNIVERSAL_SIGNATURE_VALIDATOR: '0x00000000000000000000000000000000000000f1', ESTATE_ID: 'm5',
    TIMESTAMP_ENFORCER: '0x5A11D8ff4E5Ef341c66C98dFD2441b5858d8e293', VALUE_ENFORCER: '0x147Bfc8736cC01566896442dac46499987C21E0d',
    ALLOWED_TARGETS_ENFORCER: '0x8421F81d4F5f7f64F2e518d8b2a12ef4C1d11088', ALLOWED_METHODS_ENFORCER: '0x2d1C7730D29Ba8aEE1D02f59eF0BBE88b439560e',
    DEMO_VAULT_LOCAL_KEK_SECRET: M.kek, GCP_SERVICE_ACCOUNT_JSON: M.gcp, GCP_KEK_LOCATION: 'us', GCP_KEK_KEYRING: 'ring',
    VAULT_KEY_SERVER_DELEGATE: '0x00000000000000000000000000000000000000e1',
  };
  consoleText = [];
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    spies.push(vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { consoleText.push(a.map((x) => (x instanceof Error ? `${x.message}\n${x.stack}` : typeof x === 'string' ? x : JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? String(v) : v)))).join(' ')); }));
  }
});
afterEach(() => { while (spies.length) spies.pop()!.mockRestore(); });

async function app() { vi.resetModules(); return (await import('../src/index.js')).default as { fetch: (r: Request, e: never) => Promise<Response> }; }
async function toolCall(tool: string, token: string, opts: { macSecret?: string } = {}): Promise<string> {
  const a = await app();
  const raw = JSON.stringify({ token, args: {} });
  const mac = await generateServiceMac({
    ctx: { audience: AUD, service: 'a2a-to-mcp', route: tool, bodyDigest: bodyDigestHex(raw) },
    provider: buildMacProvider(AUD, { backend: 'local-aes', config: { sessionSecretHex: opts.macSecret ?? M.mac } }),
  });
  const r = await a.fetch(new Request(`https://mcp.test/tools/${tool}`, {
    method: 'POST', body: raw,
    headers: { 'content-type': 'application/json', 'X-A2A-Mac': mac.mac, 'X-A2A-Mac-Nonce': mac.nonce, 'X-A2A-Mac-Timestamp': mac.timestamp, 'X-A2A-Mac-Key-Id': mac.keyId },
  }), env as never);
  return `${r.status} ${await r.text()}`;
}
const auditText = () => JSON.stringify(sqlite.prepare('SELECT * FROM audit_events').all());
function leaks(needles: Record<string, string>, responses: string[]) {
  const channels = { response: responses.join('\n'), console: consoleText.join('\n'), audit: auditText() };
  const found: string[] = [];
  for (const [n, needle] of Object.entries(needles)) for (const [ch, text] of Object.entries(channels)) if (text.includes(needle)) found.push(`${n} in ${ch}`);
  return found;
}
const secretNeedles = { mac: M.mac, kek: M.kek, gcpKey: 'M5GCPKEYBODY91c2', gcp: 'M5GCPMARKER', rpc: M.rpc };

describe.skipIf(!d1Available)('M5 — no credential marker leaves the vault', () => {
  it('a delegated read with a real signed token over an unreachable chain: no token, MAC, KEK, GCP key or RPC key in any channel', async () => {
    const token = await tokenFor('get_pii');
    const sigPart = token.split('.').pop()!;
    const res = [await toolCall('get_pii', token), await toolCall('get_profile', token), await toolCall('set_vault_record', token)];
    expect(consoleText.length + JSON.parse(auditText()).length).toBeGreaterThan(0); // the channels were exercised
    expect(leaks({ ...secretNeedles, token, tokenSig: sigPart }, res)).toEqual([]);
  }, 90_000);

  it('a malformed token carrying a marker: refused, and the marker is in no response, log or audit row', async () => {
    const res = [await toolCall('get_pii', M.badToken), await toolCall('get_vault_record', M.badToken)];
    expect(res.every((r) => !r.startsWith('200'))).toBe(true);
    expect(leaks({ ...secretNeedles, badToken: 'M5BADTOKENMARKER', badSig: 'M5BADTOKENSIG77' }, res)).toEqual([]);
  });

  it('a call MAC\'d under the wrong secret: refused; neither secret is shown', async () => {
    const res = [await toolCall('get_pii', await tokenFor('get_pii'), { macSecret: 'ab'.repeat(32) })];
    expect(res[0]!.startsWith('401')).toBe(true);
    expect(leaks({ ...secretNeedles, otherMac: 'ab'.repeat(32) }, res)).toEqual([]);
  });

  it('the public routes (/health, the RFC 9728 document, the OAuth mint): no secret in any answer', async () => {
    const a = await app();
    const res: string[] = [];
    for (const [path, init] of [['/health', {}], ['/.well-known/oauth-protected-resource', {}], ['/oauth/token', { method: 'POST', body: '{}' }]] as const) {
      const r = await a.fetch(new Request(`https://mcp.test${path}`, init as RequestInit), env as never);
      res.push(await r.text());
    }
    expect(leaks(secretNeedles, res)).toEqual([]);
  });

  it('NEGATIVE TWIN: the judge finds a needle placed in each channel (it is not blind)', async () => {
    console.error(`planted ${M.rpc}`);
    sqlite.prepare(`INSERT INTO audit_events (id, timestamp, action, outcome, reason) VALUES ('t', 'now', 'x', 'success', ?)`).run(M.kek);
    expect(leaks(secretNeedles, [`answer ${M.mac}`])).toEqual(expect.arrayContaining(['mac in response', 'rpc in console', 'kek in audit']));
  });
});

describe.skipIf(!d1Available)('M5 — the console is a log the Worker emits: it gets the redacted event, as the store does', () => {
  const bearer = `eyJhbGciOiJFUzI1NiJ9.${'M5BEARERMARKER'.repeat(8)}.${'s'.repeat(40)}`; // a bearer-shaped value
  const kek = `0x${'7e'.repeat(32)}`;                                                // 32 bytes under a secret name
  it('an event that carries a bearer and key-sized hex under a secret name: neither reaches the console nor the row', async () => {
    const { buildAuditSink } = await import('../src/index.js');
    const { buildEvent } = await import('@agenticprimitives/audit');
    await buildAuditSink(env as never).write(buildEvent({ action: 'vault.test.event', outcome: 'success', context: { authorization: bearer, kekSecret: kek } }));
    expect(consoleText.join('\n')).toContain('vault.test.event'); // the console line was written
    expect(leaks({ bearer: 'M5BEARERMARKER', kek: '7e7e7e7e7e7e7e7e' }, [])).toEqual([]);
  });
  it('NEGATIVE TWIN: the same event straight to a raw console sink would have shown both (the channel is real)', async () => {
    const { createConsoleAuditSink, buildEvent } = await import('@agenticprimitives/audit');
    await createConsoleAuditSink({ prefix: '[raw]' }).write(buildEvent({ action: 'vault.test.event', outcome: 'success', context: { authorization: bearer, kekSecret: kek } }));
    expect(leaks({ bearer: 'M5BEARERMARKER', kek: '7e7e7e7e7e7e7e7e' }, [])).toEqual(expect.arrayContaining(['bearer in console', 'kek in console']));
  });
});
