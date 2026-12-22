// A delegation is never a bearer credential at the vault (audit CR-3 / P1-home-vault-1; spec 448 rule 2).
//
// Drives the Worker's real routes (real service MAC, real D1 SQL over node:sqlite, the package's real token
// verification) with the chain reader stubbed to the answers the chain gives for a GENUINE person-signed, unrevoked
// delegation. The four objects a person signs for other purposes — a session leaf, a relying-site oversight wire, an
// ask-as-me wire, a vault-key authorization — are presented by a key that is not their delegate, exactly as the
// runtime's former `{delegation, requester}` path did. Every one must be refused at the auth layer. A properly bound
// token (leaf form or direct form) must still pass it: those reach the handler, which then answers
// `vault_key_unauthorized` because the test owner has no vault-key binding — an answer only an AUTHENTICATED call gets.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount, sign } from 'viem/accounts';
import { recoverAddress, serializeSignature, toFunctionSelector, encodeAbiParameters, type Hex } from 'viem';
import {
  buildSessionDelegation, buildPresentationScopeCaveat, buildCaveat, buildVaultKeyUseCaveat, buildVaultRecordScopeCaveat, buildMcpToolScopeCaveat,
  encodeTimestampTerms, encodeValueTerms, encodeAllowedTargetsTerms, encodeAllowedMethodsTerms,
  hashDelegation, mintDelegationToken, buildInvocationProof, ROOT_AUTHORITY, type Delegation,
} from '@agenticprimitives/delegation';
import { generateServiceMac, bodyDigestHex } from '@agenticprimitives/mcp-runtime';
import { buildMacProvider } from '@agenticprimitives/key-custody';
import { migratedD1, d1Available } from './support/d1.js';

// A confirmed read on the test's chain, now (spec 450: the observation cache serves only evidence of its own chain and
// within its age; aims-w2 H1 routes the vault's signature read through that cache).
const ev = () => ({ chainId: 34348, blockNumber: 1n, blockHash: `0x${'1'.repeat(64)}`, observedAt: Date.now(), source: 'test-stub' });
const stubReader = {
  chainId: 34348,
  async verifySmartAgentSignature(i: { signer: Hex; digest: Hex; signature: Hex }) {
    const who = await recoverAddress({ hash: i.digest, signature: i.signature }).catch(() => '0x');
    return { valid: who.toLowerCase() === i.signer.toLowerCase(), deployed: true, evidence: ev() };
  },
  async isDelegationRevoked() { return { revoked: false, evidence: ev() }; },
  async isSessionDelegationAccepted() { return { accepted: true, evidence: ev() }; },
  async readCustodyEpoch() { return { codeClass: 'contract', custodyEpoch: 1n, evidence: ev() }; },
};
vi.mock('@agenticprimitives/chain-state', async (orig) => ({ ...(await orig<object>()), createChainAuthorityReader: () => stubReader }));
vi.mock('@agenticprimitives/chain-state-viem', async (orig) => ({ ...(await orig<object>()), createViemChainProvider: () => ({}) }));

const CHAIN = 34348;
const DM = '0x3BBeCcC7a52E1CE04a3BF7E7404D3BCBF566C490' as const;
const ENF = {
  timestamp: '0x5A11D8ff4E5Ef341c66C98dFD2441b5858d8e293', allowedTargets: '0x8421F81d4F5f7f64F2e518d8b2a12ef4C1d11088',
  allowedMethods: '0x2d1C7730D29Ba8aEE1D02f59eF0BBE88b439560e', value: '0x147Bfc8736cC01566896442dac46499987C21E0d',
} as const;
const AUD = 'urn:mcp:server:person';

const victimKey = generatePrivateKey();
const victim = privateKeyToAccount(victimKey);           // stands for the person SA (the stub recovers its signature)
const honestSessionKey = privateKeyToAccount(generatePrivateKey());
const attacker = privateKeyToAccount(generatePrivateKey());
const now = Math.floor(Date.now() / 1000);

async function personSigns(d: Delegation): Promise<Delegation> {
  return { ...d, signature: serializeSignature(await sign({ hash: hashDelegation(d, CHAIN, DM), privateKey: victimKey })) };
}
const root = (delegate: Hex, caveats: Delegation['caveats'], salt: bigint): Delegation =>
  ({ delegator: victim.address, delegate, authority: ROOT_AUTHORITY, caveats, salt, signature: '0x' });

async function token(delegation: Delegation, signer: typeof attacker, sessionDelegation?: Delegation, sub = delegation.delegator): Promise<string> {
  const { token } = await mintDelegationToken(
    { iss: 't', aud: AUD, sub, delegation, sessionKeyAddress: signer.address, ...(sessionDelegation ? { sessionDelegation } : {}), ttlSeconds: 300, usageLimit: 10 } as never,
    (message: string) => signer.signMessage({ message }),
  );
  return token;
}

let app: { fetch: (r: Request, e: never) => Promise<Response> };
let env: Record<string, unknown>;
beforeEach(async () => {
  vi.resetModules();
  app = (await import('../src/index.js')).default as never;
  env = {
    DB: migratedD1().db, MCP_AUDIENCE: AUD, A2A_MAC_SECRET: MAC_SECRET, CHAIN_ID: String(CHAIN), RPC_URL: 'http://rpc.invalid',
    DELEGATION_MANAGER: DM, UNIVERSAL_SIGNATURE_VALIDATOR: '0x00000000000000000000000000000000000000f1',
    TIMESTAMP_ENFORCER: ENF.timestamp, VALUE_ENFORCER: ENF.value, ALLOWED_TARGETS_ENFORCER: ENF.allowedTargets, ALLOWED_METHODS_ENFORCER: ENF.allowedMethods,
  };
});
const MAC_SECRET = '11'.repeat(32);
/** What the runtime's forwardMcpToken sends: the body under a service MAC (the vault's /tools/* door). */
const post = async (tool: string, body: Record<string, unknown>) => {
  const raw = JSON.stringify(body);
  const mac = await generateServiceMac({
    ctx: { audience: AUD, service: 'a2a-to-mcp', route: tool, bodyDigest: bodyDigestHex(raw) },
    provider: buildMacProvider(AUD, { backend: 'local-aes', config: { sessionSecretHex: MAC_SECRET } }),
  });
  const r = await app.fetch(new Request(`https://mcp.test/tools/${tool}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-A2A-Mac': mac.mac, 'X-A2A-Mac-Nonce': mac.nonce, 'X-A2A-Mac-Timestamp': mac.timestamp, 'X-A2A-Mac-Key-Id': mac.keyId },
    body: raw,
  }), env as never);
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
};

const leafFor = async (sessionKey: Hex, presentsTo: Hex[]) => personSigns(buildSessionDelegation({
  delegator: victim.address, sessionKeyAddress: sessionKey, presentsTo, validUntil: now + 3600,
  enforcers: { timestamp: ENF.timestamp, value: ENF.value }, chainId: CHAIN, delegationManager: DM,
}).leaf);
const window = () => buildCaveat(ENF.timestamp, encodeTimestampTerms(0, now + 3600));
const recordScope = () => buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: ['vault:notes'], ops: ['read', 'write'] }]);

describe.skipIf(!d1Available)('a delegation is never a bearer credential at the vault (audit CR-3)', () => {
  it.each([undefined, '', '   '])('refuses a service request when no MAC provider is configured (%s)', async (secret) => {
    const d = await personSigns(root(honestSessionKey.address, [window(), recordScope()], 61n));
    env.A2A_MAC_SECRET = secret;
    const r = await post('get_vault_record', { token: await token(d, honestSessionKey), args: { recordType: 'notes' } });
    expect(r.status).toBe(401);
    expect(r.body.error).toBe('service-mac unavailable');
  });

  it('requires the signed token subject to match the grant owner even with a valid signer', async () => {
    const d = await personSigns(root(honestSessionKey.address, [window(), recordScope()], 62n));
    const signed = await token(d, honestSessionKey, undefined, attacker.address);
    expect((await post('get_vault_record', { token: signed, args: { recordType: 'notes' } })).status).toBe(401);
  });

  it('refuses an unresolved parent digest as direct grant authority or session authority', async () => {
    const authority = ('0x' + '35'.repeat(32)) as Hex;
    const d = root(honestSessionKey.address, [window(), recordScope()], 63n);
    const child = await personSigns({ ...d, authority });
    const leaf = await leafFor(honestSessionKey.address, [honestSessionKey.address]);
    const childLeaf = await personSigns({ ...leaf, authority });
    for (const signed of [
      await token(child, honestSessionKey),
      await token(child, honestSessionKey, leaf),
      await token(await personSigns(d), honestSessionKey, childLeaf),
    ]) {
      const r = await post('get_vault_record', { token: signed, args: { recordType: 'notes' } });
      expect(r.status).toBe(401);
    }
  });

  it('refuses a leaf carrying restrictions the handler only consumes from the grant', async () => {
    const d = await personSigns(root(honestSessionKey.address, [window(), recordScope()], 64n));
    const leaf = await leafFor(honestSessionKey.address, [d.delegate]);
    const otherRecord = buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: ['vault:other'], ops: ['read'] }]);
    const scopedLeaf = await personSigns({ ...leaf, caveats: [...leaf.caveats, otherRecord] });
    const signed = await token(d, honestSessionKey, scopedLeaf);
    const r = await post('get_vault_record', { token: signed, enforceBinding: false, args: { recordType: 'notes' } });
    expect(r.status).toBe(401); // no fallback to direct verification
  });

  it('refuses a second, conflicting session audience and a leaf for the wrong delegate', async () => {
    const d = await personSigns(root(honestSessionKey.address, [window(), recordScope()], 65n));
    const allowed = await leafFor(honestSessionKey.address, [d.delegate]);
    const wrong = await leafFor(honestSessionKey.address, [attacker.address]);
    const duplicate = await personSigns({ ...allowed, caveats: [...allowed.caveats, ...wrong.caveats] });
    for (const leaf of [wrong, duplicate]) {
      const r = await post('get_vault_record', { token: await token(d, honestSessionKey, leaf), args: { recordType: 'notes' } });
      expect(r.status).toBe(401);
    }
  });

  it('permits one leaf authorizing multiple listed delegates, as in a provisioned Home', async () => {
    const d = await personSigns(root('0x00000000000000000000000000000000000000e8', [window(), recordScope()], 66n));
    const leaf = await leafFor(honestSessionKey.address, [d.delegate, '0x00000000000000000000000000000000000000e9']);
    const r = await post('get_vault_record', { token: await token(d, honestSessionKey, leaf), args: { recordType: 'notes' } });
    expect(r.status).toBe(200);
    expect(r.body.error).toBe('vault_key_unauthorized');
  });

  it('refuses a presentation permission mixed into a grant or a session leaf', async () => {
    const purpose = buildPresentationScopeCaveat({
      audiences: ['urn:test:audience'], predicateDigests: [('0x' + '22'.repeat(32)) as Hex],
      issuerKeyIds: ['urn:test:issuer'], maxPresentations: 1,
    });
    const d = root(honestSessionKey.address, [window(), recordScope()], 67n);
    const mixed = await personSigns({ ...d, caveats: [...d.caveats, purpose] });
    const leaf = await leafFor(honestSessionKey.address, [d.delegate]);
    const mixedLeaf = await personSigns({ ...leaf, caveats: [...leaf.caveats, purpose] });
    for (const signed of [await token(mixed, honestSessionKey), await token(await personSigns(d), honestSessionKey, mixedLeaf)]) {
      const r = await post('get_vault_record', { token: signed, args: { recordType: 'notes' } });
      expect(r.status).toBe(401);
    }
  });

  it('refuses a session leaf presented as the root — by a stranger and by its own session key (audit CR-3)', async () => {
    const leaf = await leafFor(honestSessionKey.address, ['0x00000000000000000000000000000000000000a1']);
    for (const signer of [attacker, honestSessionKey]) {
      const r = await post('set_vault_record', { token: await token(leaf, signer), args: { recordType: 'notes', data: { x: 1 } } });
      expect(r.status).toBe(401);
    }
  });

  it('refuses a relying-site oversight wire presented by a key that is not its delegate (audit CR-3)', async () => {
    const site = await personSigns(root('0x00000000000000000000000000000000000000b2', [window(), buildCaveat(ENF.value, encodeValueTerms(0n)), buildCaveat(ENF.allowedTargets, encodeAllowedTargetsTerms(['0x00000000000000000000000000000000000000c3']))], 2n));
    expect((await post('set_vault_record', { token: await token(site, attacker), args: { recordType: 'notes', data: 1 } })).status).toBe(401);
  });

  it('refuses the ask-as-me wire as vault authority (audit CR-3)', async () => {
    const ask = await personSigns(root('0x00000000000000000000000000000000000000d4', [window(), buildCaveat(ENF.allowedMethods, encodeAllowedMethodsTerms([toFunctionSelector('harness.ask()')])), buildCaveat(ENF.allowedTargets, encodeAllowedTargetsTerms([victim.address]))], 3n));
    expect((await post('get_vault_record', { token: await token(ask, attacker), args: { recordType: 'notes' } })).status).toBe(401);
  });

  it('refuses the vault-key authorization as vault or entitlement authority (audit CR-3)', async () => {
    const vka = await personSigns(root('0xAE7ABD2B536d4B7bC9A530CBB81470810492957C', [buildVaultKeyUseCaveat({ vaultId: 'demo-mcp', kmsKeyRef: 'akcs:x', resources: ['vault:*'], classificationCeiling: 'regulated.high', ops: ['read', 'write'], noSubdelegation: true })], 4n));
    expect((await post('issue_org_entitlement', { token: await token(vka, attacker), args: { subject: attacker.address, recordType: 'notes' } })).status).toBe(401);
    expect((await post('list_vault_record', { token: await token(vka, attacker), args: {} })).status).toBe(401);
  });

  it('refuses a record-scoped grant presented by a key that is not its delegate, whatever the body asks (audit CR-3)', async () => {
    const grant = await personSigns(root('0x00000000000000000000000000000000000000e5', [window(), recordScope()], 5n));
    for (const enforceBinding of [undefined, false]) {
      const r = await post('get_vault_record', { token: await token(grant, attacker), args: { recordType: 'notes' }, enforceBinding });
      expect(r.status).toBe(401);
    }
  });

  it('serves a record-scoped grant presented by its own delegate (direct form)', async () => {
    const grant = await personSigns(root(honestSessionKey.address, [window(), recordScope()], 6n));
    const r = await post('get_vault_record', { token: await token(grant, honestSessionKey), args: { recordType: 'notes' } });
    expect(r.status).toBe(200);
    expect(r.body.error).toBe('vault_key_unauthorized'); // authenticated; the owner simply has no vault-key binding
  });

  it('serves a record-scoped grant presented under a principal-signed session leaf (leaf form)', async () => {
    const delegate = '0x00000000000000000000000000000000000000e7' as Hex;
    const grant = await personSigns(root(delegate, [window(), recordScope()], 7n));
    const leaf = await leafFor(honestSessionKey.address, [delegate]);
    const r = await post('get_vault_record', { token: await token(grant, honestSessionKey, leaf), args: { recordType: 'notes' } });
    expect(r.status).toBe(200);
    expect(r.body.error).toBe('vault_key_unauthorized');
  });

  it('administers entitlements only under a tool scope that names the tool, presented by its delegate', async () => {
    const recordScoped = await personSigns(root(honestSessionKey.address, [window(), recordScope()], 8n));
    expect((await post('list_org_entitlements', { token: await token(recordScoped, honestSessionKey) })).body).toMatchObject({ ok: false, error: 'record_scoped_delegation_not_allowed' });
    const admin = await personSigns(root(honestSessionKey.address, [window(), buildMcpToolScopeCaveat(['list_org_entitlements'])], 9n));
    const r = await post('list_org_entitlements', { token: await token(admin, honestSessionKey) });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
  });
});

describe.skipIf(!d1Available)('no vault route takes its principal from the body (audit P1-8)', () => {
  it.each(['get_impact_profile', 'set_impact_profile'])('/tools/%s does not exist (audit P1-8)', async (tool) => {
    const r = await post(tool, { args: { principal: victim.address, data: { email: 'x@example.test' } } });
    expect(r.status).toBe(404);
  });
});

describe.skipIf(!d1Available)('an entitlement group belongs to its owner (audit H-11)', () => {
  const party = () => { const key = generatePrivateKey(); return { key, sa: privateKeyToAccount(key).address, session: privateKeyToAccount(generatePrivateKey()) }; };
  /** `who` grants its own session key the named admin tool (direct form), and that key presents it. */
  async function adminToken(who: ReturnType<typeof party>, tool: string): Promise<string> {
    const d: Delegation = { delegator: who.sa, delegate: who.session.address, authority: ROOT_AUTHORITY, caveats: [window(), buildMcpToolScopeCaveat([tool])], salt: BigInt(Math.floor(Math.random() * 1e9)), signature: '0x' };
    const signed = { ...d, signature: serializeSignature(await sign({ hash: hashDelegation(d, CHAIN, DM), privateKey: who.key })) };
    return token(signed, who.session);
  }

  it('checks an explicit roster owner and defaults an omitted group grant owner to the issuer only (H-11)', async () => {
    const org = party(), member = party(), other = party();
    const groupId = 'council';
    const groupToken = await adminToken(org, 'manage_entitlement_group');
    const set = (owner: string, members: string[]) => post('manage_entitlement_group', {
      token: groupToken, args: { owner, groupId, members, op: 'set' },
    });
    expect((await set(org.sa, [member.sa])).body).toMatchObject({ ok: true, owner: org.sa, members: 1 });
    expect((await set(other.sa, [other.sa])).body).toMatchObject({ ok: false, error: 'group_owner_mismatch' });
    const grantToken = await adminToken(org, 'issue_org_entitlement');
    const issue = (extra: Record<string, unknown>) => post('issue_org_entitlement', {
      token: grantToken, args: { subjectGroup: groupId, recordType: 'notes', ...extra },
    });
    expect((await issue({ subjectGroupOwner: null })).body.ok).toBe(false);
    expect((await issue({})).body).toMatchObject({ ok: true, subjectGroupOwner: org.sa.toLowerCase() });
    const { ledgerEntitlementResolver } = await import('../src/entitlements.js');
    const may = (actor: string) => ledgerEntitlementResolver(env as never).resolve({
      actor, principal: org.sa, audience: AUD, resource: 'vault:notes', action: 'read', classification: 'internal', at: new Date(),
    } as never);
    expect((await may(member.sa)).decision).toBe('allow');
    expect((await may(other.sa)).decision).toBe('deny');
  });

  it('a stranger cannot enrol itself in another owner’s group, nor take over its rows (audit H-11)', async () => {
    const alliance = party(), org = party(), member = party(), attacker = party();
    const G = 'urn:uupg:coalition';
    const RESOURCE = 'vault:uupg:attestation-private';
    expect((await post('manage_entitlement_group', { token: await adminToken(alliance, 'manage_entitlement_group'), args: { groupId: G, members: [member.sa], op: 'set' } })).body.ok).toBe(true);
    expect((await post('issue_org_entitlement', { token: await adminToken(org, 'issue_org_entitlement'), args: { subjectGroup: G, subjectGroupOwner: alliance.sa, recordType: 'uupg:attestation-private' } })).body.ok).toBe(true);
    // The attacker writes ITS OWN roster under the same id, naming itself and the legitimate member.
    await post('manage_entitlement_group', { token: await adminToken(attacker, 'manage_entitlement_group'), args: { groupId: G, members: [attacker.sa, member.sa], op: 'add' } });

    const { ledgerEntitlementResolver } = await import('../src/entitlements.js');
    const may = (actor: string) => ledgerEntitlementResolver(env as never).resolve({ actor, principal: org.sa, audience: AUD, resource: RESOURCE, action: 'read', classification: 'internal', at: new Date() } as never);
    expect((await may(member.sa)).decision).toBe('allow');
    expect((await may(attacker.sa)).decision).toBe('deny');
    // The alliance resets its roster: the member it removed loses the grant; the attacker never had it.
    await post('manage_entitlement_group', { token: await adminToken(alliance, 'manage_entitlement_group'), args: { groupId: G, members: [], op: 'set' } });
    expect((await may(member.sa)).decision).toBe('deny');
    expect((await may(attacker.sa)).decision).toBe('deny');
  });
});

describe.skipIf(!d1Available)('the public native door applies the same binding and record-scope gate (audit P1-6)', () => {
  // The proof's signature is checked through the validator over RPC; the stub answers "valid" (an EOA's own proof).
  beforeEach(() => {
    vi.stubGlobal('fetch', async (_u: unknown, init?: { body?: string }) => {
      const req = JSON.parse(init?.body ?? '{}');
      const one = (q: { id: number; method: string }) => ({ jsonrpc: '2.0', id: q.id, result: q.method === 'eth_chainId' ? '0x863c' : '0x' + '1'.padStart(64, '0') });
      return new Response(JSON.stringify(Array.isArray(req) ? req.map(one) : one(req)), { headers: { 'content-type': 'application/json' } });
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  const native = async (signer: typeof attacker, tok: string, tool: string) => {
    const now = Date.now();
    const invocationProof = await buildInvocationProof({
      chainId: CHAIN, audience: AUD, principal: victim.address, sessionKey: signer.address, operation: tool,
      args: { args: {} }, rawDelegationToken: tok, requestId: crypto.randomUUID(), issuedAt: now, expiresAt: now + 60_000,
      sign: (digest) => signer.sign({ hash: digest }),
    });
    const r = await app.fetch(new Request('https://mcp.test/mcp/native', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: tok, invocationProof, tool, args: {} }),
    }), { ...env, DEMO_NATIVE_MCP_ENABLED: 'true' } as never);
    return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
  };

  it('refuses get_pii for an oversight wire presented by a key that is not its delegate (audit P1-6)', async () => {
    const site = await personSigns(root('0x00000000000000000000000000000000000000b2', [window(), buildCaveat(ENF.value, encodeValueTerms(0n))], 21n));
    const r = await native(attacker, await token(site, attacker), 'get_pii');
    expect(r.status).toBe(401);
  });

  it('refuses get_pii to a delegation scoped to another record (audit P1-6)', async () => {
    const grant = await personSigns(root(honestSessionKey.address, [window(), recordScope()], 22n));
    const r = await native(honestSessionKey, await token(grant, honestSessionKey), 'get_pii');
    expect(r.body).toMatchObject({ ok: false, error: 'record_scope_denied' });
  });
});

// ── INT-vault: the record-scope marker and every sensitive tool on both public doors (audit CR-3 / P1-6) ──────────

/** A VAULT_RECORD_SCOPE caveat whose terms decode to ZERO grants (the builder refuses to make one; a signer can). */
const emptyRecordScope = () => ({
  enforcer: buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: ['vault:notes'], ops: ['read'] }]).enforcer,
  terms: encodeAbiParameters([{ type: 'tuple[]', components: [{ name: 'server', type: 'string' }, { name: 'resources', type: 'string[]' }, { name: 'ops', type: 'string[]' }] }], [[]]),
  args: '0x' as Hex,
});

describe.skipIf(!d1Available)('a record-scope marker that grants zero records is not vault authority (audit CR-3)', () => {
  it.each(['get_vault_record', 'set_vault_record', 'list_vault_record', 'get_pii', 'get_org_sensitive', 'get_entitled_record'])(
    '/tools/%s refuses a delegation whose record scope names nothing, presented by its own delegate (audit CR-3)',
    async (tool) => {
      const grant = await personSigns(root(honestSessionKey.address, [window(), emptyRecordScope()], 31n));
      const r = await post(tool, { token: await token(grant, honestSessionKey), args: { recordType: 'notes', data: { x: 1 }, owner: victim.address } });
      expect(r.status).toBe(401);
      expect(String(r.body.detail)).toMatch(/grants no record/);
    },
  );

  it('an empty record scope does not lift the entitlement-admin refusal beside a tool scope (audit CR-3)', async () => {
    const grant = await personSigns(root(honestSessionKey.address, [window(), buildMcpToolScopeCaveat(['list_org_entitlements']), emptyRecordScope()], 32n));
    expect((await post('list_org_entitlements', { token: await token(grant, honestSessionKey) })).status).toBe(401);
  });

  it('a non-empty record scope beside it still serves (control)', async () => {
    const grant = await personSigns(root(honestSessionKey.address, [window(), recordScope()], 33n));
    const r = await post('get_vault_record', { token: await token(grant, honestSessionKey), args: { recordType: 'notes' } });
    expect(r.status).toBe(200);
  });
});

describe.skipIf(!d1Available)('every sensitive tool on /mcp/native and /mcp/v2 holds the binding and the record scope (audit CR-3 / P1-6)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', async (_u: unknown, init?: { body?: string }) => {
      const req = JSON.parse(init?.body ?? '{}');
      const one = (q: { id: number; method: string }) => ({ jsonrpc: '2.0', id: q.id, result: q.method === 'eth_chainId' ? '0x863c' : '0x' + '1'.padStart(64, '0') });
      return new Response(JSON.stringify(Array.isArray(req) ? req.map(one) : one(req)), { headers: { 'content-type': 'application/json' } });
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  const proof = (signer: typeof attacker, tok: string, tool: string, args: Record<string, unknown>) => {
    const now = Date.now();
    return buildInvocationProof({
      chainId: CHAIN, audience: AUD, principal: victim.address, sessionKey: signer.address, operation: tool,
      args: { args }, rawDelegationToken: tok, requestId: crypto.randomUUID(), issuedAt: now, expiresAt: now + 60_000,
      sign: (digest) => signer.sign({ hash: digest }),
    });
  };
  const native = async (signer: typeof attacker, tok: string, tool: string, args: Record<string, unknown> = {}) => {
    const r = await app.fetch(new Request('https://mcp.test/mcp/native', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: tok, invocationProof: await proof(signer, tok, tool, args), tool, args }),
    }), { ...env, DEMO_NATIVE_MCP_ENABLED: 'true' } as never);
    return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const v2 = async (signer: typeof attacker, tok: string, tool: string) => {
    const r = await app.fetch(new Request('https://mcp.test/mcp/v2', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: { token: tok, invocationProof: await proof(signer, tok, tool, {}) } } }),
    }), { ...env, DEMO_NATIVE_MCP_ENABLED: 'true' } as never);
    return (await r.json().catch(() => ({}))) as { result?: unknown; error?: { message?: string } };
  };
  const NATIVE_TOOLS: Array<[string, Record<string, unknown>]> = [
    ['get_pii', {}], ['get_org_sensitive', {}], ['get_vault_record', { recordType: 'other' }],
    ['list_vault_record', {}], ['set_vault_record', { recordType: 'other', data: { x: 1 } }],
  ];

  it.each(NATIVE_TOOLS)('/mcp/native %s refuses an oversight wire presented by a key that is not its delegate (audit CR-3)', async (tool, args) => {
    const site = await personSigns(root('0x00000000000000000000000000000000000000b2', [window(), buildCaveat(ENF.value, encodeValueTerms(0n))], 41n));
    expect((await native(attacker, await token(site, attacker), tool, args)).status).toBe(401);
  });

  it.each(NATIVE_TOOLS)('/mcp/native %s refuses a record scope that names nothing (audit CR-3)', async (tool, args) => {
    const grant = await personSigns(root(honestSessionKey.address, [window(), emptyRecordScope()], 42n));
    expect((await native(honestSessionKey, await token(grant, honestSessionKey), tool, args)).status).toBe(401);
  });

  it.each(NATIVE_TOOLS.filter(([t]) => t !== 'list_vault_record'))('/mcp/native %s refuses a delegation scoped to another record (audit P1-6)', async (tool, args) => {
    const grant = await personSigns(root(honestSessionKey.address, [window(), recordScope()], 43n));
    const r = await native(honestSessionKey, await token(grant, honestSessionKey), tool, args);
    expect(r.body).toMatchObject({ ok: false });
    expect(String(r.body.error)).toMatch(/record_scope_denied|scope/);
  });

  it.each(['get_pii', 'get_org_sensitive'])('/mcp/v2 %s refuses a key that is not the delegate, and audits the refusal (audit CR-3 / P1-6)', async (tool) => {
    const site = await personSigns(root('0x00000000000000000000000000000000000000b2', [window(), buildCaveat(ENF.value, encodeValueTerms(0n))], 44n));
    const out = await v2(attacker, await token(site, attacker), tool);
    expect(out.result).toBeUndefined();
    expect(out.error?.message).toBe('authorization failed');
    const rows = await (env.DB as { prepare: (q: string) => { all: () => Promise<{ results: unknown[] }> } })
      .prepare(`SELECT action FROM audit_events WHERE action = 'vault.holder-binding.reject'`).all();
    expect(rows.results.length).toBeGreaterThan(0);
  });

  it.each(['get_pii', 'get_org_sensitive'])('/mcp/v2 %s refuses a record scope that names nothing (audit CR-3)', async (tool) => {
    const grant = await personSigns(root(honestSessionKey.address, [window(), emptyRecordScope()], 45n));
    const out = await v2(honestSessionKey, await token(grant, honestSessionKey), tool);
    expect(out.result).toBeUndefined();
    expect(out.error?.message).toBe('authorization failed');
  });

  it.each(['get_pii', 'get_org_sensitive'])('/mcp/v2 %s refuses a delegation scoped to another record (audit P1-6)', async (tool) => {
    const grant = await personSigns(root(honestSessionKey.address, [window(), recordScope()], 46n));
    const out = await v2(honestSessionKey, await token(grant, honestSessionKey), tool);
    expect(out.result).toBeUndefined();
    expect(String(out.error?.message)).toMatch(/record_scope_denied|authorization failed/);
  });
});

describe.skipIf(!d1Available)('an organization’s own grant administers its entitlements by naming vault:entitlements.admin (spec 448 §0)', () => {
  const adminScope = (ops: ('read' | 'write')[]) => buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: ['vault:notes', 'vault:entitlements.admin'], ops }]);
  it('a record scope naming the admin resource with write issues and lists; with read only it lists and cannot issue', async () => {
    const rw = await personSigns(root(honestSessionKey.address, [window(), adminScope(['read', 'write'])], 51n));
    expect((await post('issue_org_entitlement', { token: await token(rw, honestSessionKey), args: { subject: attacker.address, recordType: 'notes' } })).body.ok).toBe(true);
    expect((await post('list_org_entitlements', { token: await token(rw, honestSessionKey) })).body.ok).toBe(true);
    const ro = await personSigns(root(honestSessionKey.address, [window(), adminScope(['read'])], 52n));
    expect((await post('list_org_entitlements', { token: await token(ro, honestSessionKey) })).body.ok).toBe(true);
    expect((await post('issue_org_entitlement', { token: await token(ro, honestSessionKey), args: { subject: attacker.address, recordType: 'notes' } })).body).toMatchObject({ ok: false, error: 'record_scoped_delegation_not_allowed' });
  });
  it('the admin record scope is still bound to its delegate (audit CR-3)', async () => {
    const rw = await personSigns(root('0x00000000000000000000000000000000000000e9', [window(), adminScope(['read', 'write'])], 53n));
    expect((await post('issue_org_entitlement', { token: await token(rw, attacker), args: { subject: attacker.address, recordType: 'notes' } })).status).toBe(401);
  });
});
