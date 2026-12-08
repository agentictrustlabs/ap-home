// REVIEW2 HOME-integration B1: a passkey or wallet steward of an organization created BEFORE the steward-managed record
// scopes existed opened its pages and got `record_scope_denied` with no remedy — the silent re-issue runs only for
// promptless (key-service, demo-persona) homes, and nothing offered a device-credential steward the prompt the runbook
// promised. Now a page refused that way waits for the offer (`GrantScopeOfferHost`'s handler): a session whose own
// credential custodies the organization on chain is shown exactly the scopes one signature adds, signs once, the grant is
// stored, and the page's read is tried again and loads. A session that does not custody the organization gets no offer.
//
// In-process: the REAL page read (`vaultReadWithDelegation`), the REAL handler and ceremony (`makeScopeRecoveryHandler`,
// `scopeReissueOffer`, `acceptScopeReissue`, `reissueInteractionsGrantOnly`, `signHashFor`), the REAL `/connect/custodies`
// route and `sessionCustodies` against an in-memory chain that applies the account's custody and ERC-1271 rules. The
// organization's object is a stub with the runtime's behaviour: it reads under the grant it holds, refuses a record its
// grant does not name, and stores a re-issued grant only when it verifies against the organization.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { encodeAbiParameters, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { generateBrokerKeypair, mintAgentSession } from '@agenticprimitives/connect';
import { decodeVaultRecordScopeTerms, hashDelegation } from '@agenticprimitives/delegation';
import { FakeChain } from '../../server/_lib/fake-chain.test-support';

const PASSKEY = `0x${'5a'.repeat(32)}` as Hex;
const WALLET_KEY = `0x${'b7'.repeat(32)}` as Hex;
const WALLET = privateKeyToAccount(WALLET_KEY);
const signatures: string[] = [];

vi.mock('../csrf', () => ({ ensureCsrfToken: async () => 't', csrfHeaders: () => ({}), invalidateCsrfCache: () => {}, resetCsrf: () => {} }));
vi.mock('../lib/wallet', async (orig) => ({
  ...(await orig<object>()),
  personalSign: async (_addr: Address, h: Hex) => { signatures.push('wallet'); return WALLET.signMessage({ message: { raw: h } }); },
  connectWallet: async () => WALLET.address,
}));
vi.mock('../connect-client', async (orig) => ({
  ...(await orig<object>()),
  // The device prompt, as the account's ERC-1271 sees it: a WebAuthn assertion naming the passkey (FakeChain checks the
  // registration, not the P-256 maths).
  passkeySignHash: async () => {
    signatures.push('passkey');
    return `0x01${encodeAbiParameters([{ type: 'tuple', components: [{ name: 'authenticatorData', type: 'bytes' }, { name: 'clientDataJSON', type: 'string' }, { name: 'challengeIndex', type: 'uint256' }, { name: 'typeIndex', type: 'uint256' }, { name: 'r', type: 'uint256' }, { name: 's', type: 'uint256' }, { name: 'credentialIdDigest', type: 'bytes32' }] }], [{ authenticatorData: '0x00', clientDataJSON: '{}', challengeIndex: 0n, typeIndex: 0n, r: 1n, s: 1n, credentialIdDigest: PASSKEY }]).slice(2)}` as Hex;
  },
  connectCustodianCached: async () => WALLET.address,
}));

const { vaultReadWithDelegation } = await import('../lib/vault-client');
const { setScopeRecoveryHandler } = await import('../lib/scope-recovery');
const { makeScopeRecoveryHandler, acceptScopeReissue } = await import('./grant-scope-offer');
const { interactionsGrantResources } = await import('../lib/grant-coverage');
const { MCP_SERVER_ID } = await import('../lib/inbox-delivery');
const { CHAIN_ID, CONTRACTS } = await import('../lib/chain');
const { onRequestPost: custodies } = await import('../../server/connect/custodies');
const { resolveOrigin } = await import('../../server/_lib/origin');
const { getServer } = await import('../../server/_lib/server-broker');

const PERSON = '0x1111111111111111111111111111111111111111';
const ORG = '0x3333333333333333333333333333333333333333';
const ISSUED = interactionsGrantResources(MCP_SERVER_ID);
const NEW_SCOPE = ISSUED.includes('vault:org.profile') ? 'vault:org.profile' : ISSUED[ISSUED.length - 1]!;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let env: any;
let iss: string;
let chain: FakeChain;
let held: string[];
let stored: number;
let shown: Array<{ adding: string[] }>;
let token: string;

const stewardship = { delegator: ORG, delegate: PERSON, authority: `0x${'ff'.repeat(32)}`, caveats: [], salt: '1', signature: '0x03' } as never;
const session = async (principal: { kind: 'passkey' | 'siwe-eoa'; id: string }) =>
  mintAgentSession({ sub: `eip155:34348:${PERSON}` as never, principal: { ...principal, assurance: 'onchain-confirmed', role: 'custody-grade' }, assurance: 'onchain-confirmed', aud: 'demo-sso', iss, ttlSeconds: 600 }, (await getServer(env)).signer);
const resourcesOf = (w: { caveats: { terms: Hex }[] }) => w.caveats.flatMap((c) => { try { return decodeVaultRecordScopeTerms(c.terms).flatMap((g) => g.resources); } catch { return []; } });

beforeAll(async () => {
  const kp = await generateBrokerKeypair('ES256');
  env = { AUTH_CODES: { get: async () => null }, BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey)), BROKER_KID: 'k', DEMO_SSO_AUD: 'demo-sso', RPC_URL: 'http://chain.test' };
  iss = resolveOrigin(new Request('https://home.test'), env);
});
beforeEach(() => {
  signatures.length = 0;
  held = ISSUED.filter((r) => r !== NEW_SCOPE); // the organization's grant predates NEW_SCOPE
  stored = 0;
  shown = [];
  chain = new FakeChain();
  chain.account(ORG, { custodians: [WALLET.address], passkeys: [PASSKEY] });
  chain.account(PERSON, { custodians: [WALLET.address], passkeys: [PASSKEY] });
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ token }) });
  chain.install({ other: async (url, init) => {
    if (url === '/connect/custodies') return custodies({ request: new Request('https://home.test/connect/custodies', { method: 'POST', headers: init?.headers as HeadersInit, body: init?.body as BodyInit }), env } as never);
    if (url === '/connect/persona-sign') return new Response(JSON.stringify({ persona: false }));
    if (url.endsWith('/agent/interactions-session-key')) return new Response(JSON.stringify({ ok: false }));
    const m = url.match(/^\/a2a\/interactions\/(0x[0-9a-f]{40})\/([\w.]+)$/);
    if (m?.[1] !== ORG) return new Response('{}', { status: 404 });
    if (m[2] === 'status') return new Response(JSON.stringify({ ok: true, granted: true, current: true, leafLive: true, recordScopes: held }));
    if (m[2] === 'steward.record.get') {
      // The runtime's DO: a read under a grant that does not name the record is refused `record_scope_denied` (409).
      return held.includes(NEW_SCOPE)
        ? new Response(JSON.stringify({ ok: true, data: { name: 'Hope Fellowship' } }))
        : new Response(JSON.stringify({ error: 'record_scope_denied' }), { status: 409 });
    }
    if (m[2] === 'grant') {
      const w = (JSON.parse(String(init?.body)) as { delegation: { delegator: string; delegate: string; authority: string; caveats: { enforcer: string; terms: Hex }[]; salt: string; signature: Hex } }).delegation;
      const digest = hashDelegation({ ...w, salt: BigInt(w.salt) } as never, CHAIN_ID, CONTRACTS.delegationManager as Address);
      const ok = w.delegator.toLowerCase() === ORG && await (chain as unknown as { validSig: (a: unknown, h: Hex, s: Hex) => Promise<boolean> }).validSig(chain.accounts.get(ORG)!, digest, w.signature);
      if (!ok) return new Response(JSON.stringify({ error: 'grant signature failed verification against the delegator' }), { status: 403 });
      held = [...new Set(resourcesOf(w))].sort();
      stored += 1;
      return new Response(JSON.stringify({ ok: true }));
    }
    return new Response('{}', { status: 404 });
  } });
});
afterEach(() => { vi.unstubAllGlobals(); setScopeRecoveryHandler(async () => false)(); });

/** The portal's handler, with the steward pressing "Sign and continue" on whatever is shown. */
const mount = (via: 'passkey' | 'wallet') => setScopeRecoveryHandler(makeScopeRecoveryHandler({
  session: () => ({ token, via }),
  present: async (offer) => { shown.push({ adding: offer.adding }); return (await acceptScopeReissue(offer, token)).ok; },
}));

describe('a passkey or wallet steward of an existing organization is offered the scope re-issue (REVIEW2 HOME-integration B1)', () => {
  for (const [via, principal] of [['passkey', { kind: 'passkey', id: PASSKEY }], ['wallet', { kind: 'siwe-eoa', id: WALLET.address }]] as const) {
    it(`${via}: the page is refused, the offer lists the scope it adds, one signature re-issues the grant, and the page loads`, async () => {
      token = await session(principal);
      const off = mount(via);
      const data = await vaultReadWithDelegation(stewardship, NEW_SCOPE.replace(/^vault:/, ''));
      off();
      expect(data).toEqual({ name: 'Hope Fellowship' });
      expect(shown).toEqual([{ adding: [NEW_SCOPE] }]);
      expect(signatures).toEqual([via]);
      expect(stored).toBe(1);
      // What was signed is what was shown: the stored grant adds exactly the shown scope to what the old one held.
      expect(held.filter((r) => r !== NEW_SCOPE).sort()).toEqual(ISSUED.filter((r) => r !== NEW_SCOPE).sort());
      expect(held).toContain(NEW_SCOPE);
    });
  }

  it('a session whose credential does not custody the organization gets no offer; the refusal stands', async () => {
    const stranger = `0x${'c3'.repeat(32)}` as Hex;
    token = await session({ kind: 'passkey', id: stranger });
    const off = mount('passkey');
    await expect(vaultReadWithDelegation(stewardship, NEW_SCOPE.replace(/^vault:/, ''))).rejects.toThrow(/record_scope_denied/);
    off();
    expect(shown).toEqual([]);
    expect(signatures).toEqual([]);
    expect(stored).toBe(0);
  });

  it('a key-service or demo-persona home is not offered a prompt here (its re-issue is the silent one at load)', async () => {
    token = await session({ kind: 'siwe-eoa', id: WALLET.address });
    const off = setScopeRecoveryHandler(makeScopeRecoveryHandler({ session: () => ({ token, via: 'google' }), present: async () => { shown.push({ adding: [] }); return true; } }));
    await expect(vaultReadWithDelegation(stewardship, NEW_SCOPE.replace(/^vault:/, ''))).rejects.toThrow(/record_scope_denied/);
    off();
    expect(shown).toEqual([]);
  });

  it('nothing is signed when the grant changed between the offer and the signature', async () => {
    token = await session({ kind: 'passkey', id: PASSKEY });
    const off = setScopeRecoveryHandler(makeScopeRecoveryHandler({
      session: () => ({ token, via: 'passkey' }),
      present: async (offer) => { held = [...ISSUED]; return (await acceptScopeReissue(offer, token)).ok; },
    }));
    await expect(vaultReadWithDelegation(stewardship, NEW_SCOPE.replace(/^vault:/, ''))).rejects.toThrow(/record_scope_denied/);
    off();
    expect(signatures).toEqual([]);
    expect(stored).toBe(0);
  });
});
