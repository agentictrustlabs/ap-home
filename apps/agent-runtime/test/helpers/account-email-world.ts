// ACCOUNT-ONLY EMAIL VERIFIED, every layer of it over one chain (helpers/account-email-chain.ts). Real code at each
// station: the three Worker routes with their own tokens, settings, ledgers and chain reads; the key's checks; the
// issuer's record in the vault's encrypted store; the ceremony; a stranger's verifier.
// Stand-ins: the town's accreditation answer, the key service (local keys), the mailbox challenge (it signs for real).
import { DatabaseSync } from 'node:sqlite';
import { createHash, generateKeyPairSync, sign as signBytes } from 'node:crypto';
import { sha256, type Address, type Hex } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { MAILBOX_RECEIPT_TYPE, MAILBOX_RULE_ID, mailboxReceiptSigningInput } from '@ap-home/shared/mailbox-receipt';
import type { AccountEmailRecord } from '@ap-home/shared/account-email';
import { jsonRpc, pinnedChainPort } from '@ap-home/shared/verified-chain';
import { sqliteVault } from '../../../vault/test/support/sqlite-vault.js';
import { createAccountEmailStore } from '../../../vault/src/account-email-store.js';
import { standingStands } from '../../src/account-email/approval.js';
import { accountEmailCeremony, accountEmailVerifier, verifierClient, type AccountEmailHomePorts } from '../../src/account-email/home.js';
import { createAccountEmailKey } from '../../src/account-email/key.js';
import { accountEmailProfile, accountIssuerKeyId } from '../../src/account-email/profile.js';
import { parseAccountEmailSettings, residentDigest } from '../../src/account-email/settings.js';
import { ACCOUNT_EMAIL_URLS, accountEmailGrant, accountEmailIssue, accountEmailSign } from '../../src/account-email/workers.js';
import { mailboxEvidencePorts } from '../../src/estate-mailbox-receipt.js';
import { buildIssuanceStanding } from '../../src/evidence/issuance-standing.js';
import { objectLedger, type LedgerObject } from '../../src/evidence/object-ledger.js';
import { signerLedger } from '../../src/evidence/estate-signer.js';
import { senderCaller } from '../../src/issuer-sender.js';
import { sqlOver } from './direct-signer.js';
import { mapStorage } from './object-storage.js';
import { CHAIN_URL, type AccountChain } from './account-email-chain.js';

export const ESTATE = 'pilot', ORIGIN = 'https://home.example', MAILBOX = 'urn:ap:estate-issuance:pilot', AUDIENCE = 'key-service';
const a = (c: string) => ('0x' + c.repeat(40)) as Address;
export const member = a('6'), stranger = a('7'), actor = a('5');
export const tokens = { issuer: 'I'.repeat(48), approver: 'A'.repeat(48), signer: 'S'.repeat(48), key: 'K'.repeat(48), status: 'O'.repeat(48) };
const realFetch = globalThis.fetch;
const hex = (t: string) => createHash('sha256').update(t).digest('hex');

export async function accountEmailWorld(chain: AccountChain) {
  const now = chain.now, approver = privateKeyToAccount(generatePrivateKey());
  const enforcers = { delegationManager: chain.delegationManager, digestBinding: a('b'), timestamp: a('c'), allowedMethods: a('d'), allowedTargets: a('e'), value: a('f') };
  const { definitionDigest, policyDigest } = accountEmailProfile(ORIGIN);
  const ceremony = (change: Record<string, unknown> = {}) => buildIssuanceStanding({ issuer: chain.issuer, approver: approver.address, homeOrigin: ORIGIN, types: [{ credentialTypeDigest: definitionDigest, policyDigest }],
    ruleIds: ['mailbox-challenge-v1'], issuerKeyId: accountIssuerKeyId(ESTATE), audience: AUDIENCE, chainId: chain.chainId, delegationManager: chain.delegationManager, enforcers, validForSeconds: 7 * 86_400 - 120, ...change } as never);
  const s2 = ceremony();
  const file = (change: Record<string, unknown> = {}) => JSON.stringify({ type: 'ap.account-email.v1', estate: ESTATE, homeOrigin: ORIGIN, custodian: chain.custodian.address.toLowerCase(), custodyEpoch: chain.custodyEpoch, actor, audience: AUDIENCE,
    chain: { chainId: chain.chainId, genesisHash: chain.genesisHash, registry: chain.registry, approvedAccounts: chain.approvedAccounts }, approvedHashRegistry: chain.approvedHashRegistry,
    standing: JSON.parse(JSON.stringify(s2.standing)), residents: { until: now() + 86_400, digests: [residentDigest(ESTATE, member)] }, callers: { signerSha256: hex(tokens.key), statusSha256: hex(tokens.status) }, ...change });
  /** Each layer's own copy of the settings: a test may spoil one. */
  const copies: Record<'approver' | 'authority' | 'signer' | 'runtime' | 'vault', string | undefined> = { approver: file(), authority: file(), signer: file(), runtime: file(), vault: file() };
  const settings = (which: keyof typeof copies = 'runtime') => parseAccountEmailSettings(copies[which]);

  // Every Worker's reader is this one `fetch` of the chain; anything else has no answer.
  const outside: string[] = [];
  const send = (async (url: string, init: RequestInit) => {
    if (chain.rpcUrl && String(url).startsWith(chain.rpcUrl)) return realFetch(url, init);
    if (String(url).replace(/\/$/, '') !== CHAIN_URL) { outside.push(String(url)); throw Error('an outside request'); }
    return Response.json(await chain.rpc(JSON.parse(String(init.body))));
  }) as typeof fetch;
  const reader = { RPC_URL: CHAIN_URL, TOWN_FINALITY: chain.finality, TOWN_EPOCH: 'ep_test' };

  const challenge = generateKeyPairSync('ec', { namedCurve: 'P-256' }), { x, y } = challenge.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const publicKeyJwk = { kty: 'EC' as const, crv: 'P-256' as const, x, y };
  let codes = 0;
  const code = (agent: string = member, checkedAt = now()) => {
    const input = mailboxReceiptSigningInput({ type: MAILBOX_RECEIPT_TYPE, estate: ESTATE, origin: ORIGIN, audience: MAILBOX, addressCommitment: 'c'.repeat(43), agent: 'eip155:' + chain.chainId + ':' + agent,
      ruleId: MAILBOX_RULE_ID, checkedAt, exp: checkedAt + 300, jti: ('code' + ++codes).padEnd(22, 'j') } as never);
    return input + '.' + signBytes('sha256', Buffer.from(input), { key: challenge.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  };
  const mailboxEnv = { MAILBOX_RECEIPT_JWK: JSON.stringify(publicKeyJwk), MAILBOX_RECEIPT_ESTATE: ESTATE, MAILBOX_RECEIPT_ORIGIN: ORIGIN, MAILBOX_RECEIPT_AUDIENCE: MAILBOX };

  const window = (t: string) => ({ tokenHash: sha256(new TextEncoder().encode(t)), validFrom: now() - 100, expiresAt: now() + 30 * 86_400 });
  const config = JSON.stringify({ tenantId: ESTATE, chainId: chain.chainId, issuer: 'https://evidence.example', audience: AUDIENCE, enforcers,
    facets: [], callers: [{ role: 'issuer', actor, ...window(tokens.issuer) }] });
  const stores = { approver: mapStorage(), authority: mapStorage() };
  const over = (store: ReturnType<typeof mapStorage>) => () => objectLedger(store, now) as unknown as LedgerObject;
  const db = new DatabaseSync(':memory:'), ledger = signerLedger(sqlOver(db), ESTATE, now);

  const state = { accredited: true, keySigned: 0, grants: 0, duringKey: undefined as (() => Promise<void>) | undefined };
  const chainPort = () => pinnedChainPort({ chainId: chain.chainId, epoch: 'ep_test', rpc: jsonRpc(CHAIN_URL, send), finality: chain.finality });
  const key = (which: keyof typeof copies = 'runtime') => { const s = settings(which); return createAccountEmailKey(s, {
    now, caller: senderCaller, chain: chainPort(), stands: () => standingStands(s, chainPort()), settle: { tries: 2, waitMs: 1, sleep: async () => undefined },
    signTypedDigest: async (hash) => { state.keySigned++; const sig = await chain.custodian.sign({ hash }); await state.duringKey?.(); return sig; },
    build: async (call) => ({ sender: chain.issuer, nonce: 0n, userOpHash: ('0x' + '12'.repeat(32)) as Hex, submit: () => chain.send(call) }), signOperation: async (hash) => chain.custodian.sign({ hash }) }); };

  const layers = {
    approver: (r: Request) => { state.grants++; return accountEmailGrant(r, { ...mailboxEnv, ACCOUNT_EMAIL: copies.approver, AUTHORITY_CONFIG: config, APPROVER_CALLER: JSON.stringify(window(tokens.approver)) } as never,
      { state: over(stores.approver), signer: () => (hash) => approver.sign({ hash }), accredited: async () => state.accredited, now }); },
    signer: (r: Request) => accountEmailSign(r, { ...reader, ACCOUNT_EMAIL: copies.signer, ACCOUNT_EMAIL_KEY: { sign: (cmd, t) => key().sign(cmd, t) }, ACCOUNT_EMAIL_KEY_TOKEN: tokens.key },
      { now, ledger: () => ledger, config: () => ({ issue: { estate: ESTATE, subject: chain.issuer, actor, chainId: chain.chainId, enforcers, evidence: { audience: AUDIENCE }, mailbox: { publicKeyJwk, audience: MAILBOX } }, callers: { issue: window(tokens.signer) } }) as never }),
    authority: (r: Request) => accountEmailIssue(r, { ...reader, ...mailboxEnv, ACCOUNT_EMAIL: copies.authority, AUTHORITY_CONFIG: config, UNIVERSAL_SIGNATURE_VALIDATOR: chain.validator, APPROVER_TOKEN: tokens.approver, BROKER_CALLER: tokens.signer,
      ESTATE_APPROVER: { fetch: layers.approver }, ESTATE_SIGNER: { fetch: layers.signer } } as never, { state: over(stores.authority), now }),
  };
  const ask = async (which: keyof typeof layers, body: unknown, token?: string, headers: Record<string, string> = {}): Promise<{ status: number; body: { signature?: Hex; error?: string; wire?: unknown; standing?: unknown } }> => {
    const [url, name, t] = which === 'approver' ? [ACCOUNT_EMAIL_URLS.grant, 'authorization', tokens.approver] : which === 'authority' ? [ACCOUNT_EMAIL_URLS.issue, 'authorization', tokens.issuer] : [ACCOUNT_EMAIL_URLS.sign, 'x-ap-authorization', tokens.signer];
    const r = await layers[which](new Request(url!, { method: 'POST', headers: { [name!]: 'Bearer ' + (token ?? t), 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }));
    return { status: r.status, body: await r.json() as never };
  };

  const { vault, sqlite } = sqliteVault(), spent = new Map<string, string>();
  const store = (which: keyof typeof copies = 'vault') => createAccountEmailStore({ settings: settings(which), vault, now, mailbox: mailboxEvidencePorts(mailboxEnv as never, { claim: async () => true }),
    receipts: { claim: async (jti, operation) => { if (!spent.has(jti)) spent.set(jti, operation); return spent.get(jti) === operation; } } });
  const held: { record: AccountEmailRecord | null; webIssued: { untouched: true } } = { record: null, webIssued: { untouched: true } };
  const verify = () => accountEmailVerifier(settings(), verifierClient(chainPort(), jsonRpc(CHAIN_URL, send)), now);
  const ports = (change: Partial<AccountEmailHomePorts> = {}): AccountEmailHomePorts => ({
    now, store: async (step, body) => store()[step](body as never) as never, verify: verify(), anchor: (c, salt) => key().anchor(c, salt),
    issue: async (order) => { const r = await ask('authority', order); if (r.status !== 200) throw Error('account_email_layer_refused'); return r.body.signature!; },
    read: async () => held.record, write: async (r) => { held.record = structuredClone(r); }, ...change });
  const home = (action: 'status' | 'connect' | 'export', receipt?: string, who: string = member, change: Partial<AccountEmailHomePorts> = {}) => accountEmailCeremony(settings(), who, { action, ...(receipt ? { receipt } : {}) }, ports(change));

  await chain.approve(s2.standingHash, true);
  return { chain, mailboxEnv, s2, ceremony, file, copies, settings, code, ask, layers, key, store, ports, home, held, verify, state, stores, spent, vault, sqlite, ledger, approver, enforcers, send, outside, stop: async () => { db.close(); await chain.stop(); } };
}
export type AccountEmailWorld = Awaited<ReturnType<typeof accountEmailWorld>>;
