// BOTH ROWS OF THE ESTATE'S CREDENTIAL TYPE TABLE, END TO END (Ring 0 spec 465 D1, §6.3).
//
// Real code at every station, fakes only at the edges an operator supplies:
//   the Home's route actions (`estateCredentialActions`) → the runtime's issuer (`createMembershipIssuer`) → the
//   private endpoint of the operator's host (`estateMembershipHost`, over the vault's own encrypted store on
//   node:sqlite and the real status acts) → the runtime's evidence client (`externalIssuance`, over the estate
//   authority binding) → the authority Worker's policy (`estateAuthorityRequest`) → the approver Worker's ports
//   (`estateApproverPorts`: the kept observation, its own custody read, its own receipt check, the accreditation
//   question, and the CHILD of the standing wire signed by key A) → the authority's own checks and the delegation
//   chain `[child, S]` (`createIssuanceRelease`) → the estate station's process (`createEstateEvidenceBroker`: its
//   own pins, its own custody read and receipt check, the evidence signature, and its own request to the key service
//   for the issuing signature) → the key service's issuance rules → the signature back to the runtime → delivery → the holder's
//   verifier (`createEstateCredentialVerifier`) → the holder's record, under the row's record key.
// Faked: the chain's finality read, the observer, each party's custody read, the host's mailbox verifier (a table;
// the approver, the authority and the station each verify the receipt's real signature with their own pinned key),
// the chain's record of what the issuer agent approved, the storage under each ledger, and the key service
// (test/helpers/key-service-fake.ts, which states the rules it models).
// (Ring 0 spec 465 §6.2.3; the threat table's rows are the last describe.)
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign as signBytes } from 'node:crypto';
import { sha256, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { LocalEs256Signer } from '@agenticprimitives/key-custody';
import {
  buildStatusListCredential, createStatusBitstring, credentialDigestOf, credentialStatusHead, encodeStatusList, issueVcJwt,
  type Hex32, type IssueVcJwtOptions, type VcJwtIssuerFacet,
} from '@agenticprimitives/verifiable-credentials';
import { createPublicationJournal, statusCommitmentCall } from '../../vault/src/issuer-publication-journal.js';
import { createIssuerStatusReceiptStore } from '../../vault/src/issuer-status-receipt.js';
import { retainedObservation } from '../../vault/src/estate-membership-ports.js';
import type { IssuerActOptions } from '../../vault/src/credential-status-acts.js';
import { sqliteAvailable, sqliteVault } from '../../vault/test/support/sqlite-vault.js';
import { estateMembershipHost, membershipApproverReads } from '../../../scripts/lib/estate-membership-host.mts';
import { createMembershipIssuer, membershipHarness, type MembershipIssuerSettings } from '../src/estate-membership-issuer';
import { estateCredentialActions, type MembershipHomePorts } from '../src/estate-membership-home';
import { createEstateCredentialVerifier, type MembershipExpectation, type MembershipRecordV1 } from '../src/estate-membership';
import { signApprovedEstateBadge } from '../src/estate-badge-issue';
import { externalIssuance, type EstateBadgeOrder } from '../src/evidence/client';
import { createEstateBadgeApprover } from '../src/evidence/estate-approver';
import { estateApproverPorts, type EstateApproverEnv } from '../src/evidence/estate-approver-worker';
import { estateAuthorityPorts, estateAuthorityRequest, type EstateAuthorityEnv } from '../src/evidence/estate-authority-worker';
import { createEstateEvidenceBroker, estateEvidencePins, type EstateEvidencePins } from '../src/evidence/estate-evidence-broker';
import { intentDigest } from '@agenticprimitives/delegation';
import { issueIntent, type EstateEvidenceRequest } from '../src/evidence/authority';
import { objectLedger, type LedgerObject } from '../src/evidence/object-ledger';
import { MAILBOX_RECEIPT_TYPE, MAILBOX_RULE_ID, mailboxReceiptSigningInput } from '@ap-home/shared/mailbox-receipt';
import { issuanceChain } from './helpers/issuance-chain';
import { directSigner, releaseFixture, RELEASE_REVISION } from './helpers/direct-signer';
import { callBroker, type Bridge } from '../src/evidence/email-transport';
import { estateSignerConfig } from '../src/evidence/estate-signer';
import { keyServiceFake } from './helpers/key-service-fake';
import { mapStorage } from './helpers/object-storage';
import { townChain, type TownWorker } from './helpers/town-chain-fake';
import { custodyAtVerifiedHead, operatorChain } from '../src/evidence/operator-chain';
import {
  ESTATE_CREDENTIAL_TYPES, estateVcFacetCredentialTypes, type EstateCredentialTypeRow, type VerifyMailboxReceipt,
} from '../src/estate-credential-types';
import type { EstateCredentialResults, MembershipExport, MembershipView } from '@ap-home/shared/estate-membership';

const hash = (n: string) => ('0x' + n.repeat(64)) as Hex32;
const sha = (n: string) => 'sha256:' + n.repeat(64);
const owner = '0x1111111111111111111111111111111111111111' as const;
const chainId = 41;
const issuer = 'eip155:41:' + owner;
const homeOrigin = 'https://home.example';
const issuerDid = 'did:web:home.example:a:' + owner;
const facets = ['issuer-key:vc-jose:pilot-connect-1', 'issuer-key:sd-jwt:pilot-connect-1'] as const;
const settings: MembershipIssuerSettings = { estate: 'pilot', estateName: 'Pilot', homeOrigin, chainId, issuer: owner, keyId: facets[0], akcsKeyId: 'key-1' };
const member = ('0x' + '3'.repeat(40)) as `0x${string}`, stranger = ('0x' + '4'.repeat(40)) as `0x${string}`;
const custody = { kind: 'eoa' as const, address: ('0x' + '7'.repeat(40)) as `0x${string}` };
const audience = 'estate-issuance';
const token = 't'.repeat(43);
const jws = (n: string) => ['aGVhZGVy', Buffer.from(n).toString('base64url'), 'c2ln'].join('.');
const a = (n: string) => ('0x' + n.repeat(40)) as Address;
// The issuer actor (the estate runtime's caller at the authority), the enforcers and the three callers' tokens.
const actor = a('5');
const enforcers = { delegationManager: a('a'), digestBinding: a('b'), timestamp: a('c'), allowedMethods: a('d'), allowedTargets: a('e'), value: a('f') };
const issuerToken = 'I'.repeat(48), holderToken = 'H'.repeat(48), approverToken = 'A'.repeat(48);
const evidence = { issuer: 'https://evidence.example', audience: 'key-service' };
const accreditation = { uid: hash('6'), chainId, rootDigest: hash('7') };
const tokenHash = (text: string) => sha256(new TextEncoder().encode(text));
/** What each ledger object's storage holds for mailbox receipts: `[jti, operation]`. */
const receiptsIn = (store: ReturnType<typeof mapStorage>) => [...store.map].filter(([k]) => k.startsWith('receipt:'))
  .map(([k, v]) => [k.slice('receipt:'.length), (v as { value: string }).value] as const);

afterEach(() => { vi.useRealTimers(); });

/** `town`: the approver, the authority and the station read a stand-in chain through their real readers, in place of
 *  each party's injected answers. `wait` runs before each answer from another party, by who answers. */
type Hop = 'chain' | 'vault' | 'accreditation' | 'approver-key' | 'station';
async function world(options: { runtimeName?: string; mailbox?: boolean; town?: boolean; wait?: (hop: Hop) => Promise<void> } = {}) {
  const hop = async (name: Hop) => { await options.wait?.(name); };
  const { vault, sqlite } = sqliteVault();
  let time = 1_800_000_000_000;
  // One clock for every party: the delegation library reads the system clock when it derives a child.
  vi.useFakeTimers({ toFake: ['Date'], now: time });
  const sec = () => Math.floor(time / 1000);
  let block = 1n, commitment = hash('0');
  const pin = { issuer: owner, resolver: '0x2222222222222222222222222222222222222222', chainId, predicate: hash('1') } as const;
  const observerId = 'eip155:42:0x' + 'b'.repeat(40);
  const verifyObserver: IssuerActOptions['verifyObserver'] = async (b) => ({ ...b, observerRef: sha('c'), authenticated: true,
    independent: true, finalized: true, pending: false, observedAtMs: time, freshUntilMs: time + 60000 });
  const status: IssuerActOptions = {
    profile: pin, vault, now: () => time, observerId,
    readFinal: async () => ({ block, blockHash: hash('f'), observedAtMs: time, freshUntilMs: time + 60000, commitment }),
    authorize: async () => true, verifyObserver, facets,
    authorizeInventory: async () => true, authorizeReservation: async () => true, authorizeStatus: async () => 'authorized',
  };
  const journal = createPublicationJournal(status);
  const genesis = credentialStatusHead(issuer, 1, []);
  await journal.begin(hash('e'), 0);
  commitment = statusCommitmentCall(pin, genesis).commitment; block++;
  await journal.finalize(hash('e'), genesis);
  const statusReceipts = createIssuerStatusReceiptStore({ vault, owner, chainId, observerId, now: () => time, authorize: async () => true, verifyObserver });
  const observe = retainedObservation({ issuer, receipts: statusReceipts, commitment: (head) => statusCommitmentCall(pin, head).commitment, read: async (head) => ({ type: 'IssuerStatusReadbackV1', issuer, sequence: head.sequence,
    revisionDigest: sha('1'), listDigests: { revocation: sha('2'), suspension: sha('3'), token: sha('4') }, issuedAt: sec() - 10, expiresAt: sec() + 600, observedAtMs: time }) });

  // The issuing key. Only a test mints one; production signs in the estate's key service under bound evidence.
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', keys.publicKey) as { kty: 'EC'; crv: 'P-256'; x: string; y: string };
  const publicKeyJwk = { kty, crv, x, y };
  const facet: VcJwtIssuerFacet = { subjectAgent: owner, keyId: facets[0], suite: 'es256-vc-jose', publicKeyJwk, credentialTypes: [...estateVcFacetCredentialTypes(undefined)] } as never;
  const signer: IssueVcJwtOptions['signer'] = { alg: 'ES256',
    sign: async (bytes) => new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, bytes as BufferSource)) };

  // The mailbox challenge service: it signs each receipt with its own key. The HOST is given a table of what each
  // receipt says; the approver, the authority and the broker are each given the service's public key and verify the
  // signature themselves.
  const challenge = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x: mx, y: my } = challenge.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const mailboxJwk = { kty: 'EC' as const, crv: 'P-256' as const, x: mx, y: my };
  const issued = new Map<string, { agent: string; checkedAt: number; jti: string }>();
  const confirm = (name: string, agent: string, jti = (name + 'j'.repeat(22)).slice(0, 22), checkedAt = sec()) => {
    const input = mailboxReceiptSigningInput({ type: MAILBOX_RECEIPT_TYPE, estate: 'pilot', origin: homeOrigin, audience, addressCommitment: 'c'.repeat(43),
      agent, ruleId: MAILBOX_RULE_ID, checkedAt, exp: checkedAt + 300, jti });
    const receipt = input + '.' + signBytes('sha256', Buffer.from(input), { key: challenge.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    issued.set(receipt, { agent, checkedAt, jti });
    return receipt;
  };
  const verifyMailboxReceipt = vi.fn<VerifyMailboxReceipt>(async (receipt, expected) => {
    const r = issued.get(receipt);
    if (!r) return { ok: false, reason: 'signature' };
    if (expected.estate !== 'pilot' || expected.origin !== homeOrigin || expected.audience !== audience) return { ok: false, reason: 'audience' };
    if (r.agent !== expected.agent) return { ok: false, reason: 'agent' };
    if (expected.now >= r.checkedAt + 300) return { ok: false, reason: 'expired' };
    return { ok: true, addressCommitment: 'c'.repeat(43), jti: r.jti, checkedAt: r.checkedAt };
  });

  // `custodies` is what the chain says; each party reads it for itself. `approverCustody` and `authorityCustody`
  // let a test make ONE party's read differ (a read that failed, or a credential removed in between).
  const world = { custodies: true, approverCustody: true, authorityCustody: true, stationCustody: true };
  const acceptMember = vi.fn(async () => world.custodies);
  const submit = vi.fn(async (p: { commitment: Hex32 }) => { commitment = p.commitment; block++; return 'final' as const; });
  const host = estateMembershipHost(settings, { ...status, acceptMember, submit, observe, periodMs: 3_600_000, publicKeyJwk,
    ...(options.mailbox === false ? {} : { mailbox: { audience, verifyMailboxReceipt } }) },
  Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex'));
  const calls: string[] = [];
  const harness = membershipHarness({ fetch: async (request) => { calls.push(new URL(request.url).pathname.split('/').pop()!); return host.endpoint(request); } }, token);

  // ── the estate's issuance chain ────────────────────────────────────────────────────────────────────────────
  // THE CEREMONY: the issuer agent's standing wire S to the approver key A, and the issuer agent's approval of its
  // hash on chain (the stand-in chain's `approved` set). The pins go to the authority, the approver and the broker.
  const rows = Object.values(ESTATE_CREDENTIAL_TYPES);
  const chain = issuanceChain({ chainId, issuer: owner, homeOrigin, issuerKeyId: facets[0], audience: evidence.audience, enforcers });
  const town = townChain({ chainId, issuer: owner, approved: chain.approved, revoked: chain.revoked, now: sec, wait: () => hop('chain') });
  const reader = (worker: TownWorker) => options.town ? { RPC_URL: town.url(worker), TOWN_FINALITY: town.finality(worker), TOWN_EPOCH: 'ep_town' } : {};
  const badgePins = (row: EstateCredentialTypeRow) => ({ estate: 'pilot', homeOrigin, ...row.profile(homeOrigin).pins, publicKeyJwk });
  const config = {
    tenantId: 'pilot', chainId, issuer: evidence.issuer, audience: evidence.audience, enforcers,
    facets: rows.map((row) => ({ kind: 'estate-membership' as const, actor, subject: owner, keyId: facets[0], akcsKeyId: settings.akcsKeyId,
      credentialType: row.typeId, badge: badgePins(row), standing: chain.built.pins })),
    callers: [{ role: 'issuer' as const, actor, tokenHash: tokenHash(issuerToken), validFrom: sec() - 100, expiresAt: sec() + 86_400 },
      { role: 'holder' as const, actor, tokenHash: tokenHash(holderToken), validFrom: sec() - 100, expiresAt: sec() + 86_400 }],
  };
  const mailboxPins = options.mailbox === false ? {} : { MAILBOX_RECEIPT_JWK: JSON.stringify(mailboxJwk), MAILBOX_RECEIPT_ESTATE: 'pilot',
    MAILBOX_RECEIPT_ORIGIN: homeOrigin, MAILBOX_RECEIPT_AUDIENCE: audience };
  const objectOver = (store: ReturnType<typeof mapStorage>) => ({ idFromName: (name: string) => name, get: () => objectLedger(store, sec) as unknown as LedgerObject });

  // THE KEY SERVICE: the issuing key under the estate station's caller, key A under the approver's caller. Neither
  // caller is allowed the other's key, and the issuing key signs only under evidence for the digest
  // (helpers/key-service-fake). The estate runtime has no caller here at all.
  const evidenceKey = LocalEs256Signer.generate();
  const issuingKey = { sign: async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, bytes as BufferSource)) };
  const keyService = keyServiceFake({ now: sec, evidence: { ...evidence, publicJwk: evidenceKey.publicJwk() },
    callers: { station: { purposes: [facets[0]], signing: ['ES256_ISSUE_SHA256'] }, approver: { purposes: ['issuance-approver:pilot'], signing: ['EIP712'] } },
    keys: { [settings.akcsKeyId]: { curve: 'P-256', purpose: facets[0], signer: issuingKey as never },
      'approver-key': { curve: 'secp256k1', purpose: 'issuance-approver:pilot', sign: chain.sign } } });

  // THE APPROVER WORKER: its own token for the host, its own custody read, its own receipt key and ledger, the
  // accreditation service, the standing wire, and key A through its own caller.
  const approverStore = mapStorage(), authorityStore = mapStorage();
  const resolve = vi.fn(async (q: { rootDigest: Hex; issuer: string }) => { await hop('accreditation'); return { decision: q.issuer === issuer ? 'accredited' : 'unknown', root: { digest: q.rootDigest } }; });
  const approverEnv = {
    AUTHORITY_CONFIG: JSON.stringify(config),
    APPROVER_CALLER: JSON.stringify({ tokenHash: tokenHash(approverToken), validFrom: sec() - 100, expiresAt: sec() + 86_400 }),
    ISSUANCE_STANDING: JSON.stringify(chain.built.standing), ISSUER: options.town ? await town.issuerDocument('pilot', a('8'), { 'es256-vc-jose': publicKeyJwk, 'es256-sd-jwt': { ...publicKeyJwk, x: 'C'.repeat(43) } }) : '',
    UNIVERSAL_SIGNATURE_VALIDATOR: options.town ? a('9') : '', ...reader('approver'),
    ACCREDITATION: JSON.stringify(accreditation), MEMBERSHIP_ACCREDITATION: { resolve },
    ESTATE_MEMBERSHIP_HOST: { kept: async (operation: Hex, t: string) => (await hop('vault'), t === token) ? host.kept(operation) : null },
    ESTATE_MEMBERSHIP_HOST_TOKEN: token, APPROVER_STATE: objectOver(approverStore), ...mailboxPins,
  } as unknown as EstateApproverEnv;
  const signedByA = vi.fn(async (digest: Hex) => { await hop('approver-key'); return keyService.eip712('approver', 'approver-key', digest); });
  const approverCustody = vi.fn(async () => world.custodies && world.approverCustody);
  const approve = createEstateBadgeApprover(estateApproverPorts(approverEnv, { now: sec, sign: signedByA, ...(options.town ? {} : { custodies: approverCustody, facet: async () => facet }) }));

  // THE ESTATE STATION's process on the operator's host: its own pins, ledger and custody read, the evidence key, and
  // the only caller of the issuing key (a 30-second token from the station's exchange, for the estate's own tenant).
  const stationCustody = vi.fn(async () => world.custodies && world.stationCustody);
  const stationIssue = vi.fn(async (ask: { tenantId: string; keyId: string; bytes: Uint8Array; evidenceToken: string; audience: string; workload: (role: 'vc') => Promise<{ token: string }> }) => {
    if (ask.tenantId !== 'pilot-issuer-v1' || (await ask.workload('vc')).token !== 'workload-vc') throw Error('wrong tenant or token');
    return keyService.issue('station', ask.keyId, ask.bytes, ask.evidenceToken);
  });
  const brokerPins = { baseUrl: 'https://keys.example', estate: 'pilot', chainId, subject: owner, actor, keyId: facets[0], enforcers,
    types: rows.map((row) => ({ credentialType: row.typeId, akcsKeyId: settings.akcsKeyId, badge: badgePins(row) })),
    standing: chain.built.pins, ...(options.mailbox === false ? {} : { mailbox: { publicKeyJwk: mailboxJwk, audience } }),
    evidence: { ...evidence, managed: { keyUrl: 'https://vault.example/keys/evidence', clientId: 'client', publicKeyJwk } } } as EstateEvidencePins;
  const brokerSpent = new Set<string>(), brokerBound = new Map<string, string>();
  const brokerPorts = {
    now: () => time, custodies: options.town ? custodyAtVerifiedHead(() => operatorChain(reader('signer'), chainId)) : stationCustody, issue: stationIssue as never,
    workload: async (role: string) => ({ token: 'workload-' + role, expiresAt: time + 30_000 }),
    consume: (...keys: string[]) => !keys.some((k) => brokerSpent.has(k)) && (keys.forEach((k) => brokerSpent.add(k)), true),
    bind: (key: string, value: string) => { if (!brokerBound.has(key)) brokerBound.set(key, value); return brokerBound.get(key) === value; },
    authority: { kid: 'evidence-1', async mint(sub: string, expiresAt: number, claims: Record<string, string>) {
      const iat = sec(), exp = Math.min(iat + 30, Math.floor(expiresAt / 1000));
      const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
      const input = enc({ alg: 'ES256', kid: 'evidence-1', typ: 'JWT' }) + '.' + enc({ ...claims, iss: evidence.issuer, aud: evidence.audience, sub, iat, nbf: iat, exp, jti: crypto.randomUUID() });
      return { token: input + '.' + Buffer.from(await evidenceKey.sign(new TextEncoder().encode(input))).toString('base64url'), expiresAt: exp * 1000 };
    } },
  };
  const broker = createEstateEvidenceBroker(brokerPins, brokerPorts);
  const askedOfBroker: EstateEvidenceRequest[] = [];
  const brokered = vi.fn(async (request: EstateEvidenceRequest) => {
    askedOfBroker.push(request);
    await hop('station');
    // As over the private network: JSON in, JSON out, under the authority Worker's lease.
    return (await broker(JSON.parse(JSON.stringify(request)), time + 60_000)).signature;
  });

  // THE AUTHORITY WORKER: its own approver token, its own chain reads, its own receipt key and ledger. No key at all.
  const authorityEnv = {
    AUTHORITY_CONFIG: JSON.stringify(config), UNIVERSAL_SIGNATURE_VALIDATOR: options.town ? a('9') : '', APPROVER_TOKEN: approverToken, ...reader('authority'),
    ESTATE_APPROVER: { fetch: (request: Request) => approve(request) }, AUTHORITY_LEDGER: objectOver(authorityStore),
    BROKER_CALLER: 'B'.repeat(48), ...mailboxPins,
  } as unknown as EstateAuthorityEnv;
  const authorityCustody = vi.fn(async () => world.custodies && world.authorityCustody);
  const authority = vi.fn((request: Request) => estateAuthorityRequest(request, () => estateAuthorityPorts(authorityEnv,
    { now: sec, estateSignature: brokered, ...(options.town ? {} : { checks: async () => chain.checks(), custodies: authorityCustody }) })));

  // THE ESTATE RUNTIME (the workload): the issuer caller at the authority. It has no caller at the key service: the
  // signature comes back from the station.
  const publicFetch = vi.fn(async (target?: unknown, init?: RequestInit) => (options.town && await town.fetch(String(target), init!)) || new Response(null, { status: 500 }));
  vi.stubGlobal('fetch', publicFetch);
  const prepareIssuance = externalIssuance({ CHAIN_ID: String(chainId), AKCS_TENANT_ID: 'pilot',
    CREDENTIAL_EVIDENCE: JSON.stringify({ url: evidence.issuer, issuer: issuerToken, holder: holderToken }),
    ESTATE_CREDENTIAL_EVIDENCE: { fetch: authority } })!;
  const issuingSign = vi.fn(async (_key: string, _bytes: Uint8Array, _ev: { evidenceToken: string; audience: string }): Promise<Uint8Array> => { throw Error('the runtime has no issuing caller'); });
  const signed: string[] = [];
  const sign = vi.fn(async (order: EstateBadgeOrder, credential: Record<string, unknown>, live: VcJwtIssuerFacet) => {
    const out = await signApprovedEstateBadge({ prepareIssuance, issuingSign }, order, credential, live);
    signed.push(Object.values(ESTATE_CREDENTIAL_TYPES).find((r) => r.typeId === order.credentialType)!.key);
    return out;
  });
  const runtime = createMembershipIssuer({ settings: { ...settings, estateName: options.runtimeName ?? settings.estateName },
    now: () => time, harness, facet: async () => facet, sign });

  // The holder's side: the Home's own verifier per row, and her vault as a map of record key → record.
  const listFacet = { ...facet, credentialTypes: [...estateVcFacetCredentialTypes(undefined), 'BitstringStatusListCredential'] } as VcJwtIssuerFacet;
  const iso = (s: number) => new Date(time + s * 1000).toISOString();
  const accreditedFor: string[] = [];
  const credentialCheck = (row: EstateCredentialTypeRow) => createEstateCredentialVerifier(row, {
    now: () => time, resolveFacet: async () => ({ ok: true, facet: listFacet }),
    fetchStatusList: async (url) => issueVcJwt(buildStatusListCredential({ issuerDid, listId: url, purpose: url.includes('/revocation/') ? 'revocation' : 'suspension',
      encodedList: await encodeStatusList(createStatusBitstring()), validFrom: iso(-1), validUntil: iso(300) }), { facet: listFacet, signer }),
    accredited: async (q) => { accreditedFor.push(q.typeId); return q.issuer === owner && q.definitionDigest === row.profile(homeOrigin).pins.definitionDigest; },
  });
  const records = new Map<string, MembershipRecordV1>();
  const expected = (who: `0x${string}`): MembershipExpectation => ({ homeOrigin, issuerDid, chainId, member: who });
  const portsFor = (who: `0x${string}`) => (row: EstateCredentialTypeRow, receipt: string | undefined): MembershipHomePorts => ({
    estate: 'pilot', expected: expected(who), now: () => time, verify: credentialCheck(row),
    read: async () => records.get(who + ' ' + row.holderRecord) ?? null,
    write: async (next) => { records.set(who + ' ' + row.holderRecord, next); },
    issuer: runtime, custody, row, ...(receipt ? { receipt } : {}),
  });
  const act = (command: object, who = member) => estateCredentialActions(portsFor(who), command);
  const results = async (command: object, who = member) => (await act(command, who) as EstateCredentialResults).results;
  const body = (credential: string) => JSON.parse(Buffer.from(credential.split('.')[1]!, 'base64url').toString());
  return { host, vault, act, results, records, confirm, verifyMailboxReceipt, acceptMember, sign, signed, calls, world, approverStore, authorityStore,
    town, chain, config, approve, approverEnv, authority, broker, brokered, askedOfBroker, brokerPins, brokerPorts, brokerBound, keyService, issuingSign, signedByA, prepareIssuance,
    approverCustody, authorityCustody, stationCustody, stationIssue, resolve, publicFetch, facet, publicKeyJwk, evidenceKey,
    accreditedFor, credentialCheck, expected, body, submit, pass: (ms: number) => { time += ms; vi.setSystemTime(time); }, sec,
    close: () => { sqlite.close(); vi.unstubAllGlobals(); } };
}

describe.runIf(sqliteAvailable)('the estate’s two credential types through one issuance path', () => {
  it('refuses an Open Badge rebuilt with the estate ID in place of the approved name, while email still verifies', async () => {
    const w = await world({ runtimeName: settings.estate });
    try {
      await w.host.publication.tick();
      const receipt = w.confirm('alice', 'eip155:41:' + member);
      const out = await w.results({ action: 'connect', types: ['member', 'email'], receipt });
      expect(out.member).toMatchObject({ held: false });
      expect(out.email).toMatchObject({ held: true, standing: 'valid' });
      expect(w.records.has(member + ' credential.membership:home')).toBe(false);
      const index = w.sign.mock.calls.findIndex(([order]) => order.credentialType === 'urn:ap:EstateMembership');
      await expect(w.sign.mock.results[index]!.value).rejects.toThrow('estate_badge_changed');
    } finally { w.close(); }
  });

  it('issues, delivers, verifies and keeps Email Verified under its own record, beside Estate Member under its own', async () => {
    const w = await world();
    await w.host.publication.tick();
    const receipt = w.confirm('alice', 'eip155:41:' + member);
    const out = await w.results({ action: 'connect', types: ['member', 'email'], receipt });
    expect(out).toEqual({ member: expect.objectContaining({ held: true, standing: 'valid', issuer: issuerDid }),
      email: expect.objectContaining({ held: true, standing: 'valid', issuer: issuerDid }) });
    expect(w.signed).toEqual(['member', 'email']);

    // Saved under the row's record key, in the row's record type; the member record is the one it always was.
    const kept = w.records.get(member + ' credential.estate-email:home')!;
    expect(kept).toMatchObject({ type: 'ap.home-estate-email.v1', revision: 0, subject: 'eip155:41:' + member, estate: 'pilot', origin: homeOrigin,
      held: { format: 'vc+jwt' } });
    expect(w.records.get(member + ' credential.membership:home')).toMatchObject({ type: 'ap.home-estate-membership.v1', revision: 0 });
    expect([...w.records.keys()].sort()).toEqual([member + ' credential.estate-email:home', member + ' credential.membership:home']);

    // The delivered credential: the email row's document, signed by the estate's one issuer, with no address in it.
    const vc = w.body(kept.held!.credential);
    expect(vc).toMatchObject({ type: ['VerifiableCredential', 'urn:ap:EstateEmailVerified'], issuer: issuerDid, holder: 'eip155:41:' + member,
      credentialSubject: { mailboxVerified: true } });
    expect(Object.keys(vc.credentialSubject)).toEqual(['mailboxVerified']);
    expect(Date.parse(vc.validUntil) - Date.parse(vc.validFrom)).toBe(2_592_000_000);
    expect(JSON.stringify(vc)).not.toContain(receipt);
    expect(w.body(w.records.get(member + ' credential.membership:home')!.held!.credential).type).toEqual(['VerifiableCredential', 'OpenBadgeCredential']);
    // The holder's own verifier accepts each under its own row only.
    expect(await w.credentialCheck(ESTATE_CREDENTIAL_TYPES.email)(kept.held!.credential, w.expected(member))).toBe('valid');
    expect(await w.credentialCheck(ESTATE_CREDENTIAL_TYPES.member)(kept.held!.credential, w.expected(member))).toBe('unknown');
    expect(await w.credentialCheck(ESTATE_CREDENTIAL_TYPES.email)(kept.held!.credential, w.expected(stranger))).toBe('unknown');
    expect(new Set(w.accreditedFor)).toEqual(new Set(['urn:ap:EstateMembership', 'urn:ap:EstateEmailVerified']));

    // The receipt was verified by the host, the approver, the authority and the broker, and spent once in each one's
    // own ledger for the one issuance. The issuer vault's record of the spend names no member and no address.
    expect(w.verifyMailboxReceipt).toHaveBeenCalled();
    expect(receiptsIn(w.approverStore)).toHaveLength(1);
    expect(receiptsIn(w.approverStore)).toEqual(receiptsIn(w.authorityStore));
    const [jti, operation] = receiptsIn(w.approverStore)[0]!;
    expect([...w.brokerBound]).toEqual([['estate-receipt:' + jti, operation]]);

    // THE CHAIN, per credential: one child of the standing wire, signed by key A through the approver's own caller,
    // bound to that credential's digest; the station was shown the child and S, read custody itself, signed evidence
    // for the same digest and asked the key service, which signed under that evidence. The runtime asked no key
    // service, and nothing went to the public evidence URL.
    expect(w.signedByA).toHaveBeenCalledTimes(2);
    expect(w.brokered).toHaveBeenCalledTimes(2);
    expect(w.stationIssue).toHaveBeenCalledTimes(2);
    expect(w.stationCustody).toHaveBeenCalledTimes(1);
    expect(w.issuingSign).not.toHaveBeenCalled();
    expect(w.publicFetch).not.toHaveBeenCalled();
    for (const [i, row] of ([ESTATE_CREDENTIAL_TYPES.member, ESTATE_CREDENTIAL_TYPES.email] as const).entries()) {
      const asked = w.askedOfBroker[i]!;
      const child = asked.mandate as Record<string, string>;
      expect(asked.standing).toEqual(w.chain.built.standing.wire);
      expect(child.authority).toBe(w.chain.built.standingHash);
      expect(child.delegator.toLowerCase()).toBe(w.chain.approver);
      expect(child.delegate).toBe(actor);
      const delivered = w.records.get(member + ' ' + row.holderRecord)!.held!.credential;
      expect(asked.claims.credential_digest).toBe(credentialDigestOf(w.body(delivered)));
      expect(asked.claims.credential_type).toBe(row.signedType);
      const evidenceBody = JSON.parse(Buffer.from(w.stationIssue.mock.calls[i]![0].evidenceToken.split('.')[1]!, 'base64url').toString());
      expect(evidenceBody).toMatchObject({ iss: evidence.issuer, aud: evidence.audience, sub: owner, issuer_key_id: facets[0],
        credential_type: row.signedType, credential_digest: asked.claims.credential_digest,
        digest: sha256(new TextEncoder().encode(delivered.split('.').slice(0, 2).join('.'))) });
      expect(evidenceBody.exp - evidenceBody.iat).toBeLessThanOrEqual(30);
    }
    // The approver asked the town's accreditation service about the issuer as CAIP-10, under the pinned link and root.
    expect(w.resolve).toHaveBeenCalledWith(expect.objectContaining({ issuer, accreditation: { uid: accreditation.uid, chainId }, rootDigest: accreditation.rootDigest,
      credentialType: 'urn:ap:EstateEmailVerified' }));
    expect(await w.host.service.receipts.claim(jti, operation, w.sec() + 300)).toBe(true);
    expect(await w.host.service.receipts.claim(jti, hash('9'), w.sec() + 300)).toBe(false);
    // Issuance stayed silent: the only commitment is the clock's.
    expect(w.submit).toHaveBeenCalledTimes(0);

    // Held now: status and export per type, and a second connect asks nobody.
    const asked = w.calls.length;
    expect(await w.results({ action: 'connect', types: ['email', 'member'], receipt })).toMatchObject({ email: { held: true, standing: 'valid' }, member: { held: true, standing: 'valid' } });
    expect(w.calls.length).toBe(asked);
    const exported = await w.results({ action: 'export', types: ['email'] }) as { email: MembershipExport };
    expect(exported.email).toMatchObject({ format: 'vc+jwt', mediaType: 'application/vc+jwt', credential: kept.held!.credential });
    expect(exported.email.verify.definition).toBe(homeOrigin + '/types/' + ESTATE_CREDENTIAL_TYPES.email.profile(homeOrigin).pins.definitionDigest + '.json');
    w.close();
  });

  it('today’s caller is unchanged: no `types`, one member view, no email record and no mailbox question', async () => {
    const w = await world();
    await w.host.publication.tick();
    const view = await w.act({ action: 'connect' }) as MembershipView;
    expect(view).toMatchObject({ held: true, standing: 'valid' });
    expect('results' in view).toBe(false);
    expect([...w.records.keys()]).toEqual([member + ' credential.membership:home']);
    expect(w.verifyMailboxReceipt).not.toHaveBeenCalled();
    expect(w.calls).toEqual(['open', 'record']);
    await expect(w.act({ action: 'connect', receipt: w.confirm('alice', 'eip155:41:' + member) })).rejects.toThrow('invalid_action');
    for (const bad of [{ action: 'connect', types: [] }, { action: 'connect', types: ['phone'] }, { action: 'connect', types: ['email', 'email'] },
      { action: 'status', types: ['email'], receipt: 'aGVhZGVy.cGF5bG9hZA.c2ln' }, { action: 'connect', types: ['email'], receipt: 'no' }, { action: 'connect', types: 'email' }])
      await expect(w.act(bad)).rejects.toThrow('invalid_action');
    w.close();
  });

  it('custody of the agent is not a mailbox: with no receipt nothing is asked, and the member type still issues', async () => {
    const w = await world();
    await w.host.publication.tick();
    expect(await w.results({ action: 'connect', types: ['email'] })).toEqual({ email: { held: false } });
    expect(w.calls).toEqual([]);
    expect(await w.results({ action: 'connect', types: ['member', 'email'] })).toMatchObject({ member: { held: true, standing: 'valid' }, email: { held: false } });
    expect(w.signed).toEqual(['member']);
    expect(await w.results({ action: 'export', types: ['member', 'email'] })).toMatchObject({ member: { format: 'vc+jwt' }, email: { error: 'not_exportable' } });
    w.close();
  });

  it('the host refuses, and reserves nothing, for an unknown, expired or another agent’s receipt', async () => {
    const w = await world();
    await w.host.publication.tick();
    const cases = [
      jws('never-issued'),
      w.confirm('other', 'eip155:41:' + stranger),
      w.confirm('old', 'eip155:41:' + member, 'o'.repeat(22), w.sec() - 300),
      w.confirm('future', 'eip155:41:' + member, 'f'.repeat(22), w.sec() + 60),
    ];
    for (const receipt of cases) {
      expect(await w.results({ action: 'connect', types: ['email'], receipt })).toEqual({ email: { held: false } });
      expect(await w.vault.readStored(owner, 'vault:credential.publication:delivery:email:' + member)).toBeNull();
    }
    expect(w.calls.every((c) => c === 'open')).toBe(true);
    expect(w.sign).not.toHaveBeenCalled();
    expect(w.records.size).toBe(0);
    // The same person with a receipt of her own is issued.
    expect(await w.results({ action: 'connect', types: ['email'], receipt: w.confirm('alice', 'eip155:41:' + member) })).toMatchObject({ email: { held: true, standing: 'valid' } });
    w.close();
  });

  it('the host refuses a receipt id that another issuance spent, even presented as fresh', async () => {
    const w = await world();
    await w.host.publication.tick();
    const first = w.confirm('alice', 'eip155:41:' + member, 'r'.repeat(22));
    expect(await w.results({ action: 'connect', types: ['email'], receipt: first })).toMatchObject({ email: { held: true } });
    // Another person's fresh-looking receipt carrying the id already spent.
    const replay = w.confirm('bob', 'eip155:41:' + stranger, 'r'.repeat(22));
    expect(await w.results({ action: 'connect', types: ['email'], receipt: replay }, stranger)).toEqual({ email: { held: false } });
    expect(await w.vault.readStored(owner, 'vault:credential.publication:delivery:email:' + stranger)).toBeNull();
    expect(w.signed).toEqual(['email']);
    w.close();
  });

  it('a host with no mailbox verifier does not issue Email Verified at all, and still issues Estate Member', async () => {
    const w = await world({ mailbox: false });
    await w.host.publication.tick();
    const receipt = w.confirm('alice', 'eip155:41:' + member);
    expect(await w.results({ action: 'connect', types: ['member', 'email'], receipt })).toMatchObject({ member: { held: true, standing: 'valid' }, email: { held: false } });
    expect(w.signed).toEqual(['member']);
    w.close();
  });

  it('the member row still needs custody now, and a mailbox receipt is not a substitute for it', async () => {
    const w = await world();
    await w.host.publication.tick();
    w.world.custodies = false;
    const receipt = w.confirm('alice', 'eip155:41:' + member);
    expect(await w.results({ action: 'connect', types: ['member', 'email'], receipt })).toMatchObject({ member: { held: false }, email: { held: true, standing: 'valid' } });
    expect(w.signed).toEqual(['email']);
    w.close();
  });
});

// THE THREAT TABLE (Ring 0 spec 465 §6.2.3). Each row is one party with everything it holds, trying to get a
// credential it should not. The other parties are the real code above.
describe.runIf(sqliteAvailable)('the issuance chain’s threat table', () => {
  /** A member issuance opened at the host by the runtime: the order the runtime would then sign. */
  async function opened(w: Awaited<ReturnType<typeof world>>) {
    await w.host.publication.tick();
    // The runtime's own signing step is replaced by one that only captures what it was about to sign.
    let captured: { order: EstateBadgeOrder; credential: Record<string, unknown>; facet: VcJwtIssuerFacet } | undefined;
    w.sign.mockImplementationOnce(async (order, credential, facet) => { captured = { order, credential, facet }; throw Error('captured'); });
    await w.results({ action: 'connect', types: ['member'] });
    if (!captured) throw Error('nothing was opened');
    return captured;
  }
  /** Core's signing input for a document, with no key asked. */
  async function signingInputOf(credential: Record<string, unknown>, facet: VcJwtIssuerFacet) {
    let input = '';
    await issueVcJwt(credential, { facet, signer: { alg: 'ES256', sign: async (bytes) => { input = new TextDecoder().decode(bytes); throw Error('captured'); } } }).catch(() => undefined);
    if (!input) throw Error('no signing input');
    return input;
  }
  const envelope = (w: Awaited<ReturnType<typeof world>>, request: unknown, extra: object = {}) =>
    new Request('https://credential-evidence.internal/v1/credential-evidence', { method: 'POST',
      headers: { authorization: 'Bearer ' + issuerToken, 'content-type': 'application/json' }, body: JSON.stringify({ chainId, tenantId: 'pilot', request, ...extra }) });

  it('(a) a compromised runtime gets no credential when custody fails, whichever party’s read says so', async () => {
    for (const fail of ['approverCustody', 'authorityCustody', 'stationCustody'] as const) {
      const w = await world();
      const { order, credential, facet } = await opened(w);
      // The host accepted her when the issuance was opened. The credential is then removed (or one party's read fails).
      w.world[fail] = false;
      await expect(signApprovedEstateBadge({ prepareIssuance: w.prepareIssuance, issuingSign: w.issuingSign }, order, credential, facet)).rejects.toThrow('credential_evidence_unavailable');
      expect((await w.authority.mock.results.at(-1)!.value as Response).status).toBe(403);
      // No evidence was signed and the key service was not asked.
      expect(w.stationIssue).not.toHaveBeenCalled();
      expect(w.issuingSign).not.toHaveBeenCalled();
      expect(w.records.size).toBe(0);
      if (fail === 'approverCustody') expect(w.signedByA).not.toHaveBeenCalled();
      // In the other cases the approver signed a child. The next party's own read still refused.
      else expect(w.signedByA).toHaveBeenCalledTimes(1);
      expect(w.brokered).toHaveBeenCalledTimes(fail === 'stationCustody' ? 1 : 0);
      // The runtime has no caller at the key service. Whatever it writes, nothing is signed for it.
      const bytes = new TextEncoder().encode('aGVhZGVy.cGF5bG9hZA');
      await expect(w.keyService.issue('runtime', settings.akcsKeyId, bytes)).rejects.toThrow('key_service_refused:unknown');
      w.close();
    }
  });

  it('(b) a compromised runtime cannot substitute its own standing wire', async () => {
    const w = await world();
    const { order, credential } = await opened(w);
    // Its own wire: the same shape, from the issuer agent to a key it holds, and even approved on chain.
    const own = privateKeyToAccount(generatePrivateKey());
    const substitute = w.chain.ceremony(own.address);
    w.chain.approved.add(substitute.standingHash);
    const row = ESTATE_CREDENTIAL_TYPES.member, pins = row.profile(homeOrigin).pins;
    const step = { credentialDigest: credentialDigestOf(credential), credentialTypeDigest: pins.definitionDigest, policyDigest: pins.policyDigest,
      issuerKeyId: facets[0], audience: evidence.audience, ruleId: row.ruleId };
    const forged = (await w.chain.child(actor, step, w.sec(), substitute.standing, (digest) => own.sign({ hash: digest })))!;
    // The authority takes no wire from its caller: the order is the whole request.
    for (const extra of [{ wire: forged.wire, standing: forged.standing }, { mandate: forged.wire }, { standing: forged.standing }])
      expect((await w.authority(envelope(w, order, extra))).status).toBe(403);
    expect((await w.authority(envelope(w, { ...order, wire: forged.wire, standing: forged.standing }))).status).toBe(403);
    // And were the authority itself made to present that chain, the station's own pins refuse it before any signature.
    await w.prepareIssuance(order);
    const judged = w.askedOfBroker.at(-1)!;
    const fresh = { ...judged, order: { ...order } };
    await expect(w.broker({ ...fresh, mandate: forged.wire, standing: forged.standing }, w.sec() * 1000 + 60_000)).rejects.toThrow('email_authority_refused');
    await expect(w.broker({ ...fresh, mandate: forged.wire }, w.sec() * 1000 + 60_000)).rejects.toThrow('email_authority_refused');
    expect(w.stationIssue).toHaveBeenCalledTimes(1);
    // The pinned chain itself was accepted once, and is refused a second time as already spent.
    expect(w.brokered).toHaveBeenCalledTimes(1);
    await expect(w.broker(JSON.parse(JSON.stringify(judged)), w.sec() * 1000 + 60_000)).rejects.toThrow('email_authority_refused');
    w.close();
  });

  it('(c) the approver alone can sign nothing', async () => {
    const w = await world();
    const { order, credential, facet } = await opened(w);
    // Everything the approver holds: its handler, key A through its own caller, the host token. It produces a child.
    const input = await signingInputOf(credential, facet);
    const bytes = new TextEncoder().encode(input);
    const row = ESTATE_CREDENTIAL_TYPES.member, pins = row.profile(homeOrigin).pins;
    const step = { credentialDigest: credentialDigestOf(credential), credentialTypeDigest: pins.definitionDigest, policyDigest: pins.policyDigest,
      issuerKeyId: facets[0], audience: evidence.audience, ruleId: row.ruleId };
    const child = (await w.chain.child(actor, step, w.sec(), w.chain.built.standing, (digest) => w.keyService.eip712('approver', 'approver-key', digest)))!;
    expect(child).not.toBeNull();
    // Its caller cannot use the issuing key, with or without something that looks like evidence.
    await expect(w.keyService.issue('approver', settings.akcsKeyId, bytes)).rejects.toThrow('key_service_refused:key_purpose');
    await expect(w.keyService.issue('approver', settings.akcsKeyId, bytes, JSON.stringify(child.wire))).rejects.toThrow('key_service_refused:key_purpose');
    // Its key is not the evidence key: a token it signs itself is not evidence. (A secp256k1 key cannot sign ES256
    // at all; this is the nearest thing it can write.)
    const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const selfMade = enc({ alg: 'ES256', typ: 'JWT' }) + '.' + enc({ iss: evidence.issuer, aud: evidence.audience, sub: owner, exp: w.sec() + 30,
      digest: sha256(bytes), issuer_key_id: facets[0], credential_type: row.signedType }) + '.' + 'x'.repeat(86);
    await expect(w.keyService.issue('station', settings.akcsKeyId, bytes, selfMade)).rejects.toThrow('key_service_refused:evidence_signature');
    // It is not a caller of the authority: its token opens nothing there, and it has no issuer token.
    const asApprover = new Request('https://credential-evidence.internal/v1/credential-evidence', { method: 'POST',
      headers: { authorization: 'Bearer ' + approverToken, 'content-type': 'application/json' }, body: JSON.stringify({ chainId, tenantId: 'pilot', request: order }) });
    expect((await w.authority(asApprover)).status).toBe(403);
    // It is not a caller of the station either (the station's one caller is the authority Worker's), and a station
    // shown its child with no order of the authority's refuses: the child alone is not a request.
    await expect(w.broker({ mandate: child.wire, standing: child.standing }, w.sec() * 1000 + 60_000)).rejects.toThrow();
    expect(w.brokered).not.toHaveBeenCalled();
    expect(w.stationIssue).not.toHaveBeenCalled();
    // Key A's caller signs an EIP-712 digest with key A, and nothing with any other key.
    await expect(w.keyService.eip712('approver', settings.akcsKeyId, hash('1'))).rejects.toThrow('key_service_refused');
    await expect(w.keyService.eip712('station', 'approver-key', hash('1'))).rejects.toThrow('key_service_refused:key_purpose');
    w.close();
  });

  it('(d) the issuing caller cannot sign a digest it has no evidence for, and the runtime is handed only a signature', async () => {
    const w = await world();
    const { order, credential, facet } = await opened(w);
    // A real issuance: the station signed evidence for the real credential and asked the key service.
    const prepared = await w.prepareIssuance(order);
    expect(prepared).toMatchObject({ evidenceToken: '', disclosures: [] });
    expect(prepared.signature).toMatch(/^[\w-]{86}$/);
    const asked = w.stationIssue.mock.calls[0]![0];
    expect(new TextDecoder().decode(asked.bytes)).toBe(prepared.input);
    // The issuing caller (the station's) with that same evidence, for another document: refused, because the
    // evidence names the digest of the signing input.
    const other = { ...credential, name: 'Another credential' };
    const otherInput = await signingInputOf(other, facet);
    await expect(w.keyService.issue('station', settings.akcsKeyId, new TextEncoder().encode(otherInput), asked.evidenceToken)).rejects.toThrow('key_service_refused:evidence_digest');
    // With no evidence, and with evidence past its end.
    await expect(w.keyService.issue('station', settings.akcsKeyId, asked.bytes)).rejects.toThrow('key_service_refused:evidence_required');
    // What the runtime was handed signs the approved document and no other.
    await expect(signApprovedEstateBadge({ prepareIssuance: async () => prepared, issuingSign: w.issuingSign }, order, other, facet)).rejects.toThrow('estate_badge_changed');
    const flipped = Buffer.from(prepared.signature!, 'base64url'); flipped[5]! ^= 1;
    await expect(signApprovedEstateBadge({ prepareIssuance: async () => ({ ...prepared, signature: flipped.toString('base64url') }), issuingSign: w.issuingSign }, order, credential, facet))
      .rejects.toThrow('estate_badge_signature');
    // An answer with both a token and a signature, or neither, is no answer.
    for (const bad of [{ ...prepared, evidenceToken: asked.evidenceToken }, { ...prepared, signature: undefined }])
      await expect(signApprovedEstateBadge({ prepareIssuance: async () => bad, issuingSign: w.issuingSign }, order, credential, facet)).rejects.toThrow('estate_badge_evidence');
    const signed = await signApprovedEstateBadge({ prepareIssuance: async () => prepared, issuingSign: w.issuingSign }, order, credential, facet);
    expect(await w.credentialCheck(ESTATE_CREDENTIAL_TYPES.member)(signed.jwt, w.expected(member))).not.toBe('unknown');
    expect(w.issuingSign).not.toHaveBeenCalled();
    w.pass(61_000);
    await expect(w.keyService.issue('station', settings.akcsKeyId, asked.bytes, asked.evidenceToken)).rejects.toThrow('key_service_refused:evidence_claims');
    // And there is no second signature for the same operation, from the authority or from the station.
    await expect(w.prepareIssuance(order)).rejects.toThrow('credential_evidence_unavailable');
    expect(w.stationIssue).toHaveBeenCalledTimes(1);
    w.close();
  });
});

// Each party alone, with the others as above: what it refuses from its own pins and its own state.
describe.runIf(sqliteAvailable)('the approver Worker and the estate station, each from its own pins', () => {
  /** An opened member issuance, and what the authority would ask the station for it (held, not sent). */
  async function judged(w: Awaited<ReturnType<typeof world>>) {
    await w.host.publication.tick();
    let order: EstateBadgeOrder | undefined;
    w.sign.mockImplementationOnce(async (o) => { order = o; throw Error('captured'); });
    await w.results({ action: 'connect', types: ['member'] });
    let held: EstateEvidenceRequest | undefined;
    w.brokered.mockImplementationOnce(async (request) => { held = JSON.parse(JSON.stringify(request)); throw Error('held'); });
    await expect(w.prepareIssuance(order!)).rejects.toThrow('credential_evidence_unavailable');
    if (!order || !held) throw Error('nothing was judged');
    return { order, held };
  }
  const lease = (w: Awaited<ReturnType<typeof world>>) => w.sec() * 1000 + 60_000;

  it('the approver keeps one child per credential, signs with key A only, and answers only its caller', async () => {
    const w = await world();
    await w.host.publication.tick();
    let order: EstateBadgeOrder | undefined;
    w.sign.mockImplementationOnce(async (o) => { order = o; throw Error('captured'); });
    await w.results({ action: 'connect', types: ['member'] });
    const intent = issueIntent(w.config, actor, order!);
    const ask = (token: string, env?: EstateApproverEnv, over: object = {}) => {
      const approve = env ? createEstateBadgeApprover(estateApproverPorts(env, { now: w.sec, custodies: w.approverCustody, facet: async () => w.facet, sign: w.signedByA, ...over })) : w.approve;
      return approve(new Request('https://estate-approver.internal/v1/credential-issue-grants', { method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ id: intentDigest(intent), intent }) }));
    };
    // The runtime's token, and no token, open nothing here.
    expect((await ask(issuerToken)).status).toBe(403);
    expect(w.signedByA).not.toHaveBeenCalled();
    const first = await ask(approverToken);
    expect(first.status).toBe(200);
    const one = await first.json() as { wire: Record<string, string>; standing: unknown };
    // A repeated read is the same wire: key A signed once.
    const two = await (await ask(approverToken)).json() as { wire: Record<string, string> };
    expect(two.wire).toEqual(one.wire);
    expect(w.signedByA).toHaveBeenCalledTimes(1);
    expect(one.standing).toEqual(w.chain.built.standing.wire);
    expect([...w.approverStore.map.keys()].filter((k) => k.startsWith('kept:'))).toHaveLength(1);
    // A key that is not the standing wire's delegate signs nothing that leaves: the answer is checked before it is kept.
    const other = privateKeyToAccount(generatePrivateKey());
    const fresh = { ...w.approverEnv, APPROVER_STATE: { idFromName: (n: string) => n, get: () => objectLedger(mapStorage(), w.sec) } } as unknown as EstateApproverEnv;
    expect((await ask(approverToken, fresh, { sign: (digest: Hex) => other.sign({ hash: digest }) })).status).toBe(403);
    // A standing wire that is not the one this Worker's facets pin, and one for another chain, are configuration errors.
    const second = w.chain.ceremony();
    expect(() => estateApproverPorts({ ...fresh, ISSUANCE_STANDING: JSON.stringify({ ...second.standing, chainId: 9 }) })).toThrow();
    expect((await ask(approverToken, { ...fresh, ISSUANCE_STANDING: JSON.stringify(second.standing) } as EstateApproverEnv)).status).toBe(403);
    // The town's answer must be `accredited` under exactly the pinned root.
    for (const answer of [null, { decision: 'unknown', root: { digest: accreditation.rootDigest } }, { decision: 'accredited', root: { digest: hash('8') } }, { decision: 'accredited' }]) {
      w.resolve.mockResolvedValueOnce(answer as never);
      expect((await ask(approverToken, fresh)).status).toBe(403);
    }
    w.resolve.mockRejectedValueOnce(Error('town unavailable'));
    expect((await ask(approverToken, fresh)).status).toBe(403);
    // Missing settings are refused when the ports are built, never defaulted.
    for (const missing of ['ESTATE_MEMBERSHIP_HOST_TOKEN', 'APPROVER_STATE', 'ACCREDITATION', 'ISSUANCE_STANDING', 'AUTHORITY_CONFIG'] as const)
      expect(() => estateApproverPorts({ ...fresh, [missing]: undefined } as never)).toThrow();
    expect(() => estateApproverPorts({ ...fresh, ACCREDITATION: JSON.stringify({ ...accreditation, extra: 1 }) } as never)).toThrow('approver_not_configured');
    w.close();
  });

  it('the station refuses what its own pins do not name, and signs once what they do', async () => {
    const w = await world();
    const { order, held } = await judged(w);
    const station = (pins: object, ports: object = {}) => createEstateEvidenceBroker({ ...w.brokerPins, ...pins } as EstateEvidencePins, { ...w.brokerPorts, ...ports });
    const own = privateKeyToAccount(generatePrivateKey());
    const email = ESTATE_CREDENTIAL_TYPES.email, memberType = w.brokerPins.types.find((t) => t.credentialType === order.credentialType)!;
    const refusals: Array<[string, ReturnType<typeof station>]> = [
      ['another standing wire pinned', station({ standing: { ...w.brokerPins.standing, standingHash: hash('9') } })],
      ['another approver pinned', station({ standing: { ...w.brokerPins.standing, approver: own.address.toLowerCase() } })],
      ['another issuer agent', station({ subject: a('9') })],
      ['another issuer actor', station({ actor: a('9') })],
      ['another facet key', station({ keyId: 'issuer-key:vc-jose:other-connect-1' })],
      ['this type not pinned', station({ types: w.brokerPins.types.filter((t) => t.credentialType !== order.credentialType) })],
      ['this type under the other type’s policy', station({ types: [{ ...memberType, badge: { ...memberType.badge, ...email.profile(homeOrigin).pins } }] })],
      ['another issuing key', station({ types: [{ ...memberType, akcsKeyId: 'key-2' }] })],
      ['another facet public key', station({ types: [{ ...memberType, badge: { ...memberType.badge, publicKeyJwk: { ...w.publicKeyJwk, x: w.evidenceKey.publicJwk().x, y: w.evidenceKey.publicJwk().y } } }] })],
      ['another evidence audience', station({ evidence: { ...w.brokerPins.evidence, audience: 'another-key-service' } })],
      ['another chain', station({ chainId: 42 })],
      ['no chain reader of its own', station({}, { custodies: undefined })],
      ['its own custody read says no', station({}, { custodies: async () => false })],
    ];
    for (const [name, issue] of refusals) await expect(issue(held, lease(w)), name).rejects.toThrow();
    // What the caller says about the request is only compared.
    const real = station({});
    for (const [name, edit] of [
      ['claims for another digest', { claims: { ...held.claims, credential_digest: hash('9') } }],
      ['another actor', { actor: a('9') }],
      ['no standing wire', { standing: held.mandate }],
      ['the standing wire as the child', { mandate: held.standing }],
      ['a permission that ended', { until: w.sec() - 1 }],
    ] as const) await expect(real({ ...held, ...edit }, lease(w)), name).rejects.toThrow('email_authority_refused');
    await expect(real(held, w.sec() * 1000 - 1), 'a caller whose lease ended').rejects.toThrow('email_authority_refused');
    expect(w.stationIssue).not.toHaveBeenCalled();
    // A key service that answers with another key's signature: nothing is returned.
    const stray = LocalEs256Signer.generate();
    await expect(station({}, { consume: () => true, issue: async (ask: { bytes: Uint8Array }) => stray.sign(ask.bytes) })(held, lease(w))).rejects.toThrow('email_authority_refused');
    // The request itself was good: this station signs it, once.
    const { signature } = await real(held, lease(w));
    expect(signature).toMatch(/^[\w-]{86}$/);
    expect(w.stationIssue).toHaveBeenCalledTimes(1);
    expect(w.stationIssue.mock.calls[0]![0]).toMatchObject({ tenantId: 'pilot-issuer-v1', keyId: settings.akcsKeyId, audience: facets[0] });
    await expect(real(held, lease(w))).rejects.toThrow('email_authority_refused');
    // Nothing judged earlier is signed later: after 301 seconds the kept observation and the child have both ended.
    const late = await world();
    const next = await judged(late);
    late.pass(301_000);
    await expect(late.broker(next.held, lease(late))).rejects.toThrow();
    expect(late.stationIssue).not.toHaveBeenCalled();
    w.close(); late.close();
  });

  it('pins that are not one estate’s are refused when the station starts', () => {
    // No world needed: the pins schema alone.
    const base = { baseUrl: 'https://keys.example', estate: 'pilot', chainId, subject: owner, actor, keyId: facets[0], enforcers,
      standing: { standingHash: hash('1'), approver: a('8') },
      evidence: { ...evidence, managed: { keyUrl: 'https://vault.example/keys/evidence', clientId: 'client', publicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43) } } },
      types: [{ credentialType: ESTATE_CREDENTIAL_TYPES.member.typeId, akcsKeyId: 'key-1',
        badge: { estate: 'pilot', homeOrigin, ...ESTATE_CREDENTIAL_TYPES.member.profile(homeOrigin).pins, publicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43) } } }] };
    expect(estateEvidencePins.safeParse(base).success).toBe(true);
    for (const bad of [{ standing: { ...base.standing, approver: actor } }, { standing: { ...base.standing, approver: owner } }, { actor: owner },
      { types: [{ ...base.types[0]!, credentialType: 'urn:ap:Unknown' }] }, { types: [...base.types, ...base.types] }, { types: [] },
      { types: [{ ...base.types[0]!, badge: { ...base.types[0]!.badge, estate: 'other' } }] }, { keyId: 'issuer-key:sd-jwt:pilot-connect-1' }, { extra: true }])
      expect(estateEvidencePins.safeParse({ ...base, ...bad }).success).toBe(false);
  });
});

// THE DIRECT ARRANGEMENT (Ring 0 spec 465 §6.2.3; decision register K44, K56): the estate station's issue checker in
// the estate's signer Worker, asking the shared key service with its own caller and the release signer for the
// evidence. Everything before the signer is the chain above, unchanged: the runtime, the host, the approver, the
// authority Worker. The authority Worker reaches the signer by its real transport (`callBroker`).
describe.runIf(sqliteAvailable)('the estate’s issuance through its signer Worker (the direct arrangement)', () => {
  const callerToken = 'B'.repeat(48), vaultToken = 'V'.repeat(48);
  async function direct(options: { mailbox?: boolean } = {}) {
    const w = await world(options);
    const { baseUrl: _listener, ...pins } = w.brokerPins;
    const issue = { ...pins, tenantId: 'pilot-issuer-v1', evidence };
    const jwk = (c: string) => ({ kty: 'EC' as const, crv: 'P-256' as const, x: c.repeat(43), y: 'y'.repeat(43) });
    const publication = {
      pins: { estate: 'pilot', issuer, homeOrigin, lists: [...facets], tenantId: 'pilot-issuer-v1', keyId: '11111111-2222-4333-8444-555555555555', publicationKeyId: 'issuer-publication:pilot-connect-1',
        evidence: RELEASE_REVISION, chainId, townEpoch: 'ep_town', resolver: a('2'), predicate: hash('5'), maxPerHour: 6 },
      keys: { lists: [{ akcsKeyId: settings.akcsKeyId, publicKeyJwk: w.publicKeyJwk }, { akcsKeyId: 'key-2', publicKeyJwk: jwk('b') }], revision: { publicKeyJwk: jwk('c') } },
    };
    const release = releaseFixture(w.sec, [
      { estate: 'pilot', issuance: { subject: owner, issuerKeyId: facets[0], credentialTypes: Object.values(ESTATE_CREDENTIAL_TYPES).map((r) => r.signedType) },
        revision: { tenantId: 'pilot-issuer-v1', keyId: publication.pins.keyId, publicationKeyId: publication.pins.publicationKeyId, issuer } },
      { estate: 'other', issuance: { subject: a('9'), issuerKeyId: 'issuer-key:vc-jose:other-connect-1', credentialTypes: ['urn:ap:EstateMember'] },
        revision: { tenantId: 'other-issuer-v1', keyId: '11111111-2222-4333-8444-555555555556', publicationKeyId: 'issuer-publication:other-connect-1', issuer: 'eip155:41:' + a('9') } },
    ], w.evidenceKey);
    const parsed = estateSignerConfig(JSON.stringify({ kms: { baseUrl: 'https://keys.example' }, issue, publication,
      callers: { issue: { tokenHash: 'a'.repeat(64), validFrom: 1, expiresAt: 2 }, publication: { tokenHash: 'b'.repeat(64), validFrom: 1, expiresAt: 2 } } }));
    // The shared key service: this Worker's `issue` caller, in the estate's tenant, under evidence.
    const asked: { tenantId: string; caller: string; keyId: string; purpose: string; evidence?: { audience: string; evidenceToken: string } }[] = [];
    const sign = vi.fn(async (ask: Parameters<Parameters<typeof directSigner>[3]['sign']>[0]) => {
      asked.push({ tenantId: ask.tenantId, caller: ask.caller, keyId: ask.keyId, purpose: ask.purpose, ...(ask.evidence ? { evidence: ask.evidence } : {}) });
      if (ask.tenantId !== 'pilot-issuer-v1' || ask.caller !== 'issue' || ask.purpose !== 'ES256_ISSUE_SHA256') throw Error('not this caller');
      return w.keyService.issue('station', ask.keyId, ask.message, ask.evidence?.evidenceToken);
    });
    const signerCustody = vi.fn(async () => w.world.custodies && w.world.stationCustody);
    const make = (releaseIndex = 0) => directSigner({ issue: parsed.issue, publication: parsed.publication }, { issue: callerToken, publication: vaultToken }, () => w.sec() * 1000,
      { sign, release: release.client(releaseIndex), custodies: signerCustody, readCommitment: async () => hash('0') });
    let signer = make();
    const env = (change: Partial<Bridge> = {}) => ({ BROKER_CALLER: callerToken, BROKER_STATION: 'estate-direct', ESTATE_SIGNER: { fetch: (request: Request) => signer.fetch(request) }, ...change }) as Bridge;
    const transport = { env: env() };
    w.brokered.mockImplementation(async (request) => {
      w.askedOfBroker.push(request);
      const out = await callBroker(transport.env, 'issue', request);
      if (typeof out.signature !== 'string' || Object.keys(out).length !== 1) throw Error('evidence_denied');
      return out.signature;
    });
    return { w, release, sign, asked, signerCustody, transport, env, parsed, issue, publication, swap: (releaseIndex: number) => { signer = make(releaseIndex); }, signer: () => signer };
  }

  it('issues both rows: the signer re-checks the order, the release signer writes the evidence, the shared key service signs once each', async () => {
    const d = await direct();
    await d.w.host.publication.tick();
    const receipt = d.w.confirm('alice', 'eip155:41:' + member);
    const out = await d.w.results({ action: 'connect', types: ['member', 'email'], receipt });
    expect(out).toEqual({ member: expect.objectContaining({ held: true, standing: 'valid', issuer: issuerDid }), email: expect.objectContaining({ held: true, standing: 'valid', issuer: issuerDid }) });
    // The station's process was never asked: an estate is on one arrangement.
    expect(d.w.stationIssue).not.toHaveBeenCalled();
    expect(d.sign).toHaveBeenCalledTimes(2);
    expect(d.asked.map(({ evidence: _e, ...rest }) => rest)).toEqual([0, 1].map(() => ({ tenantId: 'pilot-issuer-v1', caller: 'issue', keyId: settings.akcsKeyId, purpose: 'ES256_ISSUE_SHA256' })));
    expect(d.asked.every((x) => x.evidence!.audience === facets[0])).toBe(true);
    // The evidence: the release signer's, for this estate's facet and issuer agent, 30 seconds.
    expect(d.release.state.asked.map((x) => x.path)).toEqual(['/v1/release/issuance', '/v1/release/issuance']);
    // Both issuance requests run concurrently. Verify each proof regardless of arrival order.
    const proofs = d.asked.map(x => JSON.parse(Buffer.from(x.evidence!.evidenceToken.split('.')[1]!, 'base64url').toString()));
    expect(proofs.map(p => p.credential_type).sort()).toEqual([
      ESTATE_CREDENTIAL_TYPES.member.signedType, ESTATE_CREDENTIAL_TYPES.email.signedType,
    ].sort());
    for (const claims of proofs) {
      expect(claims).toMatchObject({ iss: evidence.issuer, aud: evidence.audience, sub: owner, issuer_key_id: facets[0] });
      expect(claims.exp - claims.iat).toBe(30);
    }
    // The signer made its own custody read, and spent the mailbox receipt in its own ledger.
    expect(d.signerCustody).toHaveBeenCalled();
    expect(d.signer().db.prepare('SELECT COUNT(*) AS n FROM bound').get()).toEqual({ n: 1 });
    expect(Number((d.signer().db.prepare('SELECT COUNT(*) AS n FROM spent').get() as { n: number }).n)).toBeGreaterThanOrEqual(2);
  });

  it('a request the signer already answered is not signed again, and one without custody by its own read is not signed at all', async () => {
    const d = await direct({ mailbox: false });
    await d.w.host.publication.tick();
    expect(await d.w.results({ action: 'connect', types: ['member'] })).toMatchObject({ member: { held: true } });
    const first = d.w.askedOfBroker[0]!;
    await expect(callBroker(d.transport.env, 'issue', first)).rejects.toThrow('authority_offline');   // spent
    expect(d.sign).toHaveBeenCalledTimes(1);
    const other = await direct({ mailbox: false });
    await other.w.host.publication.tick();
    other.w.world.stationCustody = false;
    expect(await other.w.results({ action: 'connect', types: ['member'] })).not.toMatchObject({ member: { held: true } });
    expect(other.w.brokered).toHaveBeenCalledTimes(1);
    expect(other.sign).not.toHaveBeenCalled();
    expect(other.release.state.asked).toEqual([]);
  });

  it('stops when the release signer will not write for this estate, or is away: nothing is asked of the key service', async () => {
    const d = await direct({ mailbox: false });
    await d.w.host.publication.tick();
    d.swap(1);   // the signer holds ANOTHER estate's release token
    expect(await d.w.results({ action: 'connect', types: ['member'] })).not.toMatchObject({ member: { held: true } });
    expect(d.release.state.asked).toHaveLength(1);
    expect(d.sign).not.toHaveBeenCalled();
    const away = await direct({ mailbox: false });
    await away.w.host.publication.tick();
    away.release.state.down = true;
    expect(await away.w.results({ action: 'connect', types: ['member'] })).not.toMatchObject({ member: { held: true } });
    expect(away.sign).not.toHaveBeenCalled();
  });

  it('answers the issue route to the authority Worker’s token only, at its own origin, and logs no request', async () => {
    const d = await direct({ mailbox: false });
    await d.w.host.publication.tick();
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let held: EstateEvidenceRequest | undefined;
    d.w.brokered.mockImplementationOnce(async (request) => { held = JSON.parse(JSON.stringify(request)); throw Error('held'); });
    await d.w.results({ action: 'connect', types: ['member'] });
    const ask = (change: { token?: string; url?: string; headers?: Record<string, string> } = {}) => d.signer().fetch(new Request(change.url ?? 'https://estate-signer.internal/v1/estate-signer/issue',
      { method: 'POST', headers: { 'content-type': 'application/json', 'x-ap-authorization': 'Bearer ' + (change.token ?? callerToken), ...change.headers }, body: JSON.stringify(held) }));
    for (const refused of [ask({ token: vaultToken }), ask({ token: 'x'.repeat(48) }), ask({ url: 'http://127.0.0.1:8791/v1/estate-authority/issue' }),
      ask({ url: 'https://estate-signer.internal/v1/estate-signer/publish' }), ask({ url: 'https://estate-signer.internal/v1/estate-authority/issue' }), ask({ headers: { authorization: 'Bearer x' } })]) {
      const answer = await refused;
      expect(answer.status).toBe(403);
      expect(Object.keys(await answer.json() as object)).toEqual(['error']);
    }
    expect(d.sign).not.toHaveBeenCalled();
    const ok = await ask();
    expect(ok.status).toBe(200);
    expect(Object.keys(await ok.json() as object)).toEqual(['signature']);
    const said = logged.mock.calls.map((c) => String(c[0])).join('\n');
    for (const secret of [callerToken, vaultToken, member, held!.document ? JSON.stringify(held!.document).slice(0, 40) : member]) expect(said).not.toContain(secret);
    logged.mockRestore();
  });

  it('an estate is on one arrangement: the transport refuses a mixed or unknown setting before anything is sent', async () => {
    const d = await direct({ mailbox: false });
    const request = { any: 'thing' };
    const vpc = { fetch: vi.fn(async () => Response.json({ signature: 'x' })) };
    const signerBinding = { fetch: vi.fn(async () => Response.json({ signature: 'x' })) };
    const cases: Partial<Bridge>[] = [
      { BROKER_STATION: 'estate-direct', ESTATE_SIGNER: undefined },                         // direct, no signer bound
      { BROKER_STATION: 'estate-direct', ESTATE_SIGNER: signerBinding, BROKER_VPC: vpc },     // direct, the station still bound
      { BROKER_STATION: 'estate-direct', ESTATE_SIGNER: signerBinding, BROKER_ORIGIN: 'https://x.example' },
      { BROKER_STATION: 'estate', ESTATE_SIGNER: signerBinding, BROKER_VPC: vpc },            // the station, the signer also bound
      { BROKER_STATION: 'estate', ESTATE_SIGNER: signerBinding },
      { BROKER_STATION: 'direct', ESTATE_SIGNER: signerBinding },                             // an unknown word
    ];
    for (const change of cases) await expect(callBroker({ BROKER_CALLER: callerToken, ...change } as Bridge, 'issue', request)).rejects.toThrow('authority_offline');
    expect(vpc.fetch).not.toHaveBeenCalled();
    expect(signerBinding.fetch).not.toHaveBeenCalled();
    // The direct transport carries only the issue role.
    for (const role of ['holder', 'issuer', 'vault'] as const) await expect(callBroker(d.env(), role, request)).rejects.toThrow('authority_offline');
    // Each arrangement addresses its own party.
    await callBroker({ BROKER_CALLER: callerToken, BROKER_STATION: 'estate', BROKER_VPC: vpc } as unknown as Bridge, 'issue', request);
    expect((vpc.fetch.mock.calls[0] as unknown as [Request])[0].url).toBe('http://127.0.0.1:8791/v1/estate-authority/issue');
    await callBroker({ BROKER_CALLER: callerToken, BROKER_STATION: 'estate-direct', ESTATE_SIGNER: signerBinding } as unknown as Bridge, 'issue', request);
    expect((signerBinding.fetch.mock.calls[0] as unknown as [Request])[0].url).toBe('https://estate-signer.internal/v1/estate-signer/issue');
  });

  it('parses its configuration strictly: one estate, one tenant and one issuer in both halves, and no managed key', async () => {
    const d = await direct();
    const base = { kms: { baseUrl: 'https://keys.example' }, issue: d.issue, publication: d.publication,
      callers: { issue: { tokenHash: 'a'.repeat(64), validFrom: 1, expiresAt: 2 }, publication: { tokenHash: 'b'.repeat(64), validFrom: 1, expiresAt: 2 } } };
    const parse = (change: Record<string, unknown> = {}) => estateSignerConfig(JSON.stringify({ ...base, ...change }));
    expect(parse().issue.tenantId).toBe('pilot-issuer-v1');
    const entry = { account: 'eip155:41:' + a('a'), keyId: 'accreditor-list-a', role: 'root-status' };
    expect(parse({ accreditors: { tenant: 'ap1-accreditors-v1', maxPerHour: 4, entries: [entry] },
      callers: { ...base.callers, accreditors: [{ tokenHash: 'c'.repeat(64), validFrom: 1, expiresAt: 2 }] } }).accreditors).toMatchObject({ tenant: 'ap1-accreditors-v1' });
    for (const bad of [
      { issue: { ...d.issue, tenantId: undefined } }, { issue: { ...d.issue, tenantId: 'other-issuer-v1' } }, { issue: { ...d.issue, estate: 'other' } },
      { issue: { ...d.issue, evidence: d.w.brokerPins.evidence } },                              // a managed key is the station's
      { issue: { ...d.issue, evidence: RELEASE_REVISION } },                                    // one authority for both
      { issue: { ...d.issue, baseUrl: 'https://elsewhere.example' } }, { kms: { baseUrl: 'http://keys.example' } }, { kms: { baseUrl: 'https://keys.example/x' } },
      { publication: { ...d.publication, pins: { ...d.publication.pins, issuer: 'eip155:41:' + a('9') } } },
      { publication: { ...d.publication, keys: { ...d.publication.keys, lists: [{ ...d.publication.keys.lists[0], akcsKeyId: 'key-9' }, d.publication.keys.lists[1]] } } },
      { callers: { issue: base.callers.issue, publication: base.callers.issue } }, { callers: { issue: base.callers.issue } },
      { accreditors: { tenant: 'ap1-accreditors-v1', maxPerHour: 4, entries: [entry] } },      // accreditors without a caller
      { callers: { ...base.callers, accreditors: [{ tokenHash: 'c'.repeat(64), validFrom: 1, expiresAt: 2 }] } },
      { accreditors: { tenant: 'pilot-issuer-v1', maxPerHour: 4, entries: [entry] }, callers: { ...base.callers, accreditors: [{ tokenHash: 'c'.repeat(64), validFrom: 1, expiresAt: 2 }] } },
      { extra: 1 },
    ]) expect(() => parse(bad), JSON.stringify(bad).slice(0, 100)).toThrow('estate_signer_not_configured');
    expect(() => estateSignerConfig(undefined)).toThrow('estate_signer_not_configured');
  });
});

// ONE VIEW OF THE CHAIN PER JUDGEMENT (Ring 0 spec 466 L5). The approver, the authority and the station read the
// stand-in town chain through their real readers here. What a judgement checks, what refuses it, and what it must
// not spend or sign when it refuses are the same as before; only how the reads travel changed.
describe.runIf(sqliteAvailable)('one verified head per judgement', () => {
  const opened = async (w: Awaited<ReturnType<typeof world>>, type: 'member' | 'email' = 'member') => {
    await w.host.publication.tick();
    const row = ESTATE_CREDENTIAL_TYPES[type];
    const receipt = w.confirm('alice', 'eip155:41:' + member);
    const operation = hash(type === 'member' ? 'd' : '9');
    await w.host.service.open({ member, operation, observedAt: w.sec(), expiresAt: w.sec() + 300, ...(type === 'member' ? { custody } : { type, receipt }) });
    const order = { kind: 'estate-membership', subject: owner, member, keyId: facets[0], akcsKeyId: settings.akcsKeyId, credentialType: row.typeId, operation } as EstateBadgeOrder;
    return order;
  };
  const spentBy = (store: ReturnType<typeof mapStorage>) => [...store.map.keys()].map((k) => k.split(':')[0]).sort();

  it.each(['member', 'email'] as const)('%s: issues with one head per judgement, every read pinned to it, and one exit comparison after the last read', async (type) => {
    const w = await world({ town: true });
    w.town.state.advance = true;
    const order = await opened(w, type);
    await expect(w.prepareIssuance(order)).resolves.toMatchObject({ signature: expect.stringMatching(/^[\w-]{86}$/) });
    const reads = (worker: TownWorker) => w.town.requests.filter((r) => r.worker === worker);
    // Two judgements at the authority and two approvals: each took its own head, and no two are the same block.
    for (const worker of ['authority', 'approver'] as const) {
      const heads = w.town.heads.filter((h) => h.worker === worker).map((h) => h.height);
      expect(heads).toHaveLength(2);
      expect(new Set(heads).size).toBe(2);
      const named = reads(worker).flatMap((r) => r.blocks);
      expect(new Set(named)).toEqual(new Set(heads.map(w.town.hashAt)));
      // The chain id and the reader's own block, the reads, and the exit comparison. In that order, twice.
      const trips = reads(worker).map((r) => r.asked);
      expect(trips.filter((t) => t.includes('chainId'))).toHaveLength(2);
      expect(trips.filter((t) => t.join() === 'block')).toHaveLength(4);
      expect(trips.at(-1)).toEqual(['block']);
    }
    const custodyRead = type === 'member' ? ['isCustodian'] : [];
    expect(reads('authority').map((r) => r.asked).filter((t) => !['chainId', 'block'].includes(t.join())))
      .toEqual([0, 1].map(() => ['code', 'code', ...custodyRead, 'isRevoked', 'isRevoked', 'custodyEpoch', 'isValidSig', 'isValidSig']));
    // Trips to its own reader: the authority 8, the approver 8 (10 with the custody read, which waits for the record).
    expect(reads('authority')).toHaveLength(8);
    expect(reads('approver')).toHaveLength(type === 'member' ? 10 : 8);
    expect(reads('signer')).toHaveLength(type === 'member' ? 4 : 0);
    expect(w.signedByA).toHaveBeenCalledTimes(1);
    w.close();
  });

  it('a head that stops being canonical refuses, at either Worker, before anything is spent or signed there', async () => {
    for (const worker of ['approver', 'authority'] as const) {
      const w = await world({ town: true });
      const order = await opened(w);
      // The block is replaced after this Worker's reads were answered: only the exit comparison can see it.
      w.town.state.onRequest = (who, asked) => { if (who === worker && asked.includes(worker === 'authority' ? 'isValidSig' : 'getAttestation')) w.town.state.orphaned.add(w.town.state.height); };
      await expect(w.prepareIssuance(order)).rejects.toThrow('credential_evidence_unavailable');
      expect(w.brokered).not.toHaveBeenCalled();
      expect(w.stationIssue).not.toHaveBeenCalled();
      expect(w.authorityStore.map.size).toBe(0);
      expect(w.signedByA).toHaveBeenCalledTimes(worker === 'approver' ? 0 : 1);
      if (worker === 'approver') expect(w.approverStore.map.size).toBe(0);
      w.close();
    }
  });

  it('every refusal is still a refusal, and spends and signs nothing the checks before it did not already', async () => {
    type W = Awaited<ReturnType<typeof world>>;
    // [what is wrong, who signs a child (key A), what the authority's ledger holds]
    const cases: [string, 'member' | 'email', (w: W) => void, number, string[]][] = [
      ['custody is gone', 'member', (w) => { w.town.state.custodian = false; }, 0, []],
      ['the issuer facet is revoked', 'member', (w) => { w.town.state.facetRevoked = true; }, 0, []],
      ['the issuer is not accredited', 'member', (w) => { w.resolve.mockResolvedValue({ decision: 'unknown', root: { digest: accreditation.rootDigest } }); }, 0, []],
      ['the accreditation service fails', 'member', (w) => { w.resolve.mockRejectedValue(Error('away')); }, 0, []],
      ['every reader is on another chain', 'member', (w) => { w.town.state.chainId = 42; }, 0, []],
      ['the standing wire is revoked', 'member', (w) => { w.chain.revoked.add(w.chain.built.standingHash); }, 1, []],
      ['the standing wire is not approved', 'member', (w) => { w.chain.approved.clear(); }, 1, []],
      // The receipt is spent by the evidence check, which comes before the delegation checks, as it always has.
      ['the standing wire is revoked, for a mailbox', 'email', (w) => { w.chain.revoked.add(w.chain.built.standingHash); }, 1, ['receipt']],
    ];
    for (const [name, type, change, children, ledger] of cases) {
      const w = await world({ town: true });
      const order = await opened(w, type);
      change(w);
      await expect(w.prepareIssuance(order), name).rejects.toThrow('credential_evidence_unavailable');
      expect(w.signedByA, name).toHaveBeenCalledTimes(children);
      expect(spentBy(w.authorityStore), name).toEqual(ledger);
      expect(w.brokered, name).not.toHaveBeenCalled();
      expect(w.stationIssue, name).not.toHaveBeenCalled();
      w.close();
    }
  });

  it('the judgement after the signature reads a new head, and sees what changed while the key was signing', async () => {
    for (const change of ['custody', 'revocation', 'orphan'] as const) {
      const w = await world({ town: true });
      w.town.state.advance = true;
      const order = await opened(w);
      const signs = w.stationIssue.getMockImplementation()!;
      w.stationIssue.mockImplementation(async (ask) => {
        const signature = await signs(ask);
        if (change === 'custody') w.town.state.custodian = false;
        if (change === 'revocation') w.chain.revoked.add(w.chain.built.standingHash);
        if (change === 'orphan') w.town.state.onRequest = (who, asked) => { if (who === 'authority' && asked.includes('isValidSig')) w.town.state.orphaned.add(w.town.heads.filter((h) => h.worker === 'authority').at(-1)!.height); };
        return signature;
      });
      await expect(w.prepareIssuance(order), change).rejects.toThrow('credential_evidence_unavailable');
      expect(w.stationIssue).toHaveBeenCalledTimes(1);
      const heads = w.town.heads.filter((h) => h.worker === 'authority');
      expect(heads).toHaveLength(2);
      expect(heads[1]!.height).toBeGreaterThan(heads[0]!.height);
      w.close();
    }
  });

  it('writes one line of stage times per request at the authority and the approver: names and numbers only', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const w = await world({ town: true });
    const order = await opened(w);
    await w.prepareIssuance(order);
    const lines = logged.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('estate_issue_stages')).map((l) => JSON.parse(l) as { worker: string; ok: boolean; ms: number; stages: Record<string, number> });
    logged.mockRestore();
    expect(lines.map((l) => [l.worker, l.ok])).toEqual([['approver', true], ['approver', true], ['authority', true]]);
    expect(Object.keys(lines[2]!.stages).sort()).toEqual(['first_delegation', 'first_evidence', 'first_exit', 'first_grant', 'second_delegation', 'second_evidence', 'second_exit', 'second_grant', 'signature', 'spend']);
    expect(Object.keys(lines[0]!.stages).sort()).toEqual(['accreditation', 'badge', 'connection', 'exit', 'facet', 'head', 'mandate']);
    for (const l of lines) {
      expect(Object.keys(l).sort()).toEqual(['kind', 'ms', 'ok', 'stages', 'worker']);
      expect([l.ms, ...Object.values(l.stages)].every((n) => typeof n === 'number')).toBe(true);
      expect(JSON.stringify(l)).not.toMatch(/0x|eip155|urn:/);
    }
    w.close();
  });
});
