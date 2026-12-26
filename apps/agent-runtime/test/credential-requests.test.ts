// A CREDENTIAL REQUEST FROM ANOTHER AGENT, END TO END (Ring 0 spec 467): a real verifier, the runtime's inbox and
// action, the presenter over the real mandate judgement, and the release signer's real evidence. Stand-ins: the
// network between them, the chain (one agent whose signature is one local key), and the key service (a local P-256 key).
import { describe, expect, it, vi } from 'vitest';
import { LocalEs256Signer } from '@agenticprimitives/key-custody';
import { hashDelegation, type Delegation } from '@agenticprimitives/delegation';
import { createVerifier, credentialSetOf, requestDigestOf, type OpenRequest } from '@ap-federation/credential-request';
import { presentationApproval, presentationKeyPurpose } from '@ap-home/shared/presentation-approval';
import { recoverAddress, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { credentialRequestAction, heldCredentials, presentationSettings, publicVerifierPorts, receiveCredentialRequest, waitingRequests, withCredentialRequests, type WaitingCall } from '../src/credential-requests.js';
import { createPresenter, presenterConfig } from '../src/evidence/presenter.js';
import { presenterRequest, PRESENTER_URL } from '../src/evidence/presenter-worker.js';
import { RELEASE_ISSUANCE_PATH, RELEASE_PRESENTATION_PATH, RELEASE_SIGNER_ORIGIN, createReleaseSigner, releaseClient, releaseSignerConfig, releaseSignerRequest } from '../src/evidence/release-signer.js';
import { releaseFixture, tokenHashOf } from './helpers/direct-signer.js';
import { observedChecksFrom } from './helpers/observed-chain.js';

const at = (c: string) => ('0x' + c.repeat(40)) as Address;
const CHAIN = 41, NOW = Math.floor(Date.now() / 1000), ACTOR = at('9');
const enforcers = { delegationManager: at('1'), digestBinding: at('2'), allowedMethods: at('3'), allowedTargets: at('4'), timestamp: at('5'), value: at('6') };
const MEMBER = 'urn:ap:EstateMembership', NAME = 'https://names.example/credentials/NameRegistered/1';
const BOTH = [{ id: 'member', typeId: MEMBER }, { id: 'name', typeId: NAME }];
const DID = 'did:web:verifier.example', TOKEN = 'P'.repeat(48);
const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const credential = (type: string, holder: string, exp = NOW + 3600) => `${enc({ alg: 'ES256', typ: 'vc+jwt' })}.${enc({ type, holder, exp })}.${enc('sig')}`;
const payload = (jws: string) => JSON.parse(Buffer.from(jws.split('.')[1]!, 'base64url').toString()) as Record<string, unknown>;

function world() {
  const person = privateKeyToAccount(generatePrivateKey()), holder = person.address.toLowerCase() as Address, did = `did:pkh:eip155:${CHAIN}:${holder}`;
  const key = LocalEs256Signer.generate(), request = LocalEs256Signer.generate(), { x, y } = key.publicJwk() as { x: string; y: string };
  const publicKeyJwk = { kty: 'EC' as const, crv: 'P-256' as const, x, y };
  // The release signer, with one presenter.
  const base = releaseFixture(() => NOW, []);
  const release = createReleaseSigner({ ...base.config, presenters: [{ estate: 'hope', tokenHash: tokenHashOf(TOKEN), validFrom: NOW - 1, expiresAt: NOW + 1e6 }] },
    { now: () => NOW, evidence: base.evidenceKey, revision: LocalEs256Signer.generate() });
  const ask = releaseClient({ fetch: (r) => releaseSignerRequest(r, () => release) }, TOKEN);
  // The presenter.
  const config = presenterConfig.parse({ kms: { baseUrl: 'https://keys.example', tenantId: 'hope-issuer-v1', keyId: '11111111-2222-4333-8444-555555555555', publicKeyJwk },
    chainId: CHAIN, actor: ACTOR, enforcers, caller: { tokenHash: tokenHashOf(TOKEN), validFrom: NOW - 1, expiresAt: NOW + 1e6 } });
  const spent = new Set<string>(), revoked = new Set<string>(), signed: { venue: string; evidence: Record<string, unknown> }[] = [];
  const digestOf = (d: Delegation) => hashDelegation(d, CHAIN, enforcers.delegationManager);
  const presenter = createPresenter(config, {
    now: () => NOW,
    checks: async () => observedChecksFrom<Delegation>({ delegationDigest: digestOf, isRevoked: async (d) => revoked.has(digestOf(d)),
      verifySignature: async ({ signer, digest, signature }) => (await recoverAddress({ hash: digest, signature })).toLowerCase() === signer.toLowerCase() },
      { CHAIN_ID: String(CHAIN), DELEGATION_MANAGER: enforcers.delegationManager }),
    spend: async (h) => !spent.has(h) && !!spent.add(h), evidence: ask.presentation,
    sign: async (m, e) => { signed.push({ venue: e.audience, evidence: payload(e.evidenceToken) }); return key.sign(m); },
  });
  // The verifier and the network.
  const open = new Map<string, OpenRequest>();
  const asker = createVerifier({ did: DID, keyId: 'k1', basePath: '/present' }, {
    now: () => NOW, signer: request,
    store: { put: async (id, r) => void open.set(id, r), read: async (id) => open.get(id) ?? null, take: async (id) => { const r = open.get(id) ?? null; open.delete(id); return r; } },
    verifyHolderKey: async ({ statement, jwk }) => (statement as { x?: string }).x === jwk.x,
    verifyCredential: async (jwt) => { const c = payload(jwt); return { valid: true, holder: c.holder as string, credential: c, credentialDigest: ('0x' + tokenHashOf(jwt)) as never, typeId: c.type as string } as never; },
  });
  const answers: unknown[] = [], fetched: string[] = [];
  const net = { now: () => NOW, resolveDid: async () => ({ id: DID, verificationMethod: [{ id: DID + '#k1', type: 'JsonWebKey', controller: DID, publicKeyJwk: request.publicJwk() }], assertionMethod: [DID + '#k1'], authentication: [DID + '#k1'] }),
    fetch: async (url: string, init: RequestInit) => { fetched.push(url); const id = url.split('/')[4]!;
      if (init.method === 'POST') { const a = await asker.receive(id, new URLSearchParams(String(init.body))); answers.push(a); return new Response(null, { status: a.outcome === 'refused' ? 400 : 200 }); }
      const s = await asker.serve(id); return new Response(s.body ?? null, { status: s.status }); } };
  const store = new Map<string, unknown>();
  const kv = { get: async <T,>(k: string) => structuredClone(store.get(k)) as T | undefined, put: async (k: string, v: unknown) => void store.set(k, structuredClone(v)) };
  const vault: Record<string, string> = { [MEMBER]: credential(MEMBER, did), [NAME]: credential(NAME, did) };
  const ports = { ...net, waiting: (call: WaitingCall) => waitingRequests(kv, call, NOW), settings: { actor: ACTOR, publicKeyJwk, nameTypeId: NAME }, person: holder, chainId: CHAIN,
    held: async (ids: readonly string[]) => Object.fromEntries(ids.filter((i) => vault[i]).map((i) => [i, vault[i]!])),
    present: async (o: Record<string, unknown>) => presenter(o).then((r) => r.presentations, (e: Error) => ({ refused: e.message })) };
  const act = (c: unknown) => credentialRequestAction(c, ports);
  type Listed = { id: string; request: Parameters<typeof requestDigestOf>[0] & { clientId: string }; credentials: Record<string, string>; missing: string[]; host: string };
  const list = async () => (await act({ action: 'list' })).body.requests as Listed[];
  const approve = async (w: Listed, over: { credentials?: Record<string, string>; actor?: Address; by?: typeof person } = {}) => {
    const d = presentationApproval({ holder, actor: over.actor ?? ACTOR, enforcers, salt: 7n, now: NOW, terms: { audience: w.request.clientId, requestDigest: await requestDigestOf(w.request),
      credentialSet: await credentialSetOf(over.credentials ?? w.credentials), count: w.request.asked.length } });
    const signature = await (over.by ?? person).sign({ hash: digestOf({ ...d, signature: '0x' }) });
    return JSON.parse(JSON.stringify({ ...d, signature }, (_, v) => typeof v === 'bigint' ? v.toString() : v)) as Record<string, unknown>;
  };
  return { asker, ports, list, act, approve, answers, fetched, signed, revoked, digestOf, presenter, config, did, vault, release, store, holder,
    receive: async () => { const q = await asker.ask(did, BOTH); return receiveCredentialRequest(q.authorizationRequest, ports); } };
}
const statement = (w: ReturnType<typeof world>) => ({ x: w.ports.settings.publicKeyJwk.x });

describe('a credential request to a person’s agent', () => {
  it('waits for the person, and on her signature both credentials reach the verifier in one answer', async () => {
    const w = world();
    expect(await w.receive()).toBe(true);
    const [r] = await w.list();
    expect(r).toMatchObject({ host: 'verifier.example', missing: [], credentials: { member: w.vault[MEMBER], name: w.vault[NAME] } });
    expect(JSON.stringify(r)).not.toContain('"state"');
    expect(w.answers).toEqual([]);
    const out = await w.act({ action: 'approve', id: r!.id, approval: await w.approve(r!), statement: statement(w) });
    expect(out).toEqual({ status: 200, body: { outcome: 'presented' } });
    expect(w.answers).toEqual([{ outcome: 'presented', holder: w.did, credentials: { member: payload(w.vault[MEMBER]!), name: payload(w.vault[NAME]!) } }]);
    // Two signatures, each under evidence for this verifier and this request, and nothing that could issue.
    expect(w.signed).toHaveLength(2);
    for (const s of w.signed) {
      expect(s.venue).toBe(w.asker.clientId);
      expect(Object.keys(s.evidence).sort()).toEqual(['aud', 'digest', 'exp', 'iat', 'iss', 'jti', 'nbf', 'predicate_digest', 'sub', 'venue']);
      expect(s.evidence).toMatchObject({ venue: w.asker.clientId, predicate_digest: await requestDigestOf(r!.request), sub: w.holder, exp: NOW + 30 });
    }
    expect(new Set(w.signed.map((s) => s.evidence.digest)).size).toBe(2);
    expect(await w.list()).toEqual([]);
  });

  it('an approval shows only what it names, to the one it names, once, and only while it stands', async () => {
    const w = world(); await w.receive(); const [r] = await w.list(); const good = await w.approve(r!);
    const order = { holder: w.holder, approval: good, request: { clientId: r!.request.clientId, asked: r!.request.asked, nonce: r!.request.nonce, responseUri: r!.request.responseUri }, credentials: r!.credentials, holderKeyStatement: statement(w) };
    const other = credential(NAME, w.did, NOW + 7200);
    const refused: [string, unknown][] = [
      ['another verifier', { ...order, request: { ...order.request, clientId: 'decentralized_identifier:did:web:other.example' } }],
      ['another nonce', { ...order, request: { ...order.request, nonce: 'n'.repeat(43) } }],
      ['another address', { ...order, request: { ...order.request, responseUri: 'https://other.example/x' } }],
      ['another credential', { ...order, credentials: { ...order.credentials, name: other } }],
      ['another person', { ...order, holder: at('8') }],
      ['granted to somebody else', { ...order, approval: await w.approve(r!, { actor: at('7') }) }],
      ['signed by somebody else', { ...order, approval: await w.approve(r!, { by: privateKeyToAccount(generatePrivateKey()) }) }],
      ['no approval at all', { ...order, approval: { ...good, caveats: (good.caveats as unknown[]).slice(0, 1) } }],
    ];
    for (const [why, bad] of refused) await expect(w.presenter(bad), why).rejects.toThrow('presentation_not_approved');
    for (const bad of [{ ...order, extra: 1 }, { ...order, credentials: { member: 'x' } }, null]) await expect(w.presenter(bad)).rejects.toThrow('presentation_malformed');
    expect(w.signed).toEqual([]);
    w.revoked.add(w.digestOf({ ...good, salt: 7n } as never));
    await expect(w.presenter(order)).rejects.toThrow('presentation_not_approved');
    w.revoked.clear();
    await expect(w.presenter(order)).resolves.toHaveProperty('presentations');
    await expect(w.presenter(order)).rejects.toThrow('presentation_already_signed');
    expect(w.signed).toHaveLength(2);
  });

  it('a no, and a credential she lacks, look the same to the verifier', async () => {
    const w = world(); await w.receive();
    delete w.vault[NAME];
    const [r] = await w.list();
    expect(r!.missing).toEqual([NAME]);
    expect(await w.act({ action: 'approve', id: r!.id, approval: await w.approve(r!), statement: statement(w) })).toEqual({ status: 403, body: { error: 'credential_missing' } });
    expect(w.answers).toEqual([]);
    expect(await w.act({ action: 'decline', id: r!.id })).toEqual({ status: 200, body: { outcome: 'declined' } });
    expect(w.answers).toEqual([{ outcome: 'declined' }]);
    expect(await w.act({ action: 'decline', id: r!.id })).toMatchObject({ status: 404 });
    for (const bad of [null, {}, { action: 'list', id: 'x' }, { action: 'approve', id: 'x' }, { action: 'put' }]) expect((await w.act(bad)).status).toBe(400);
  });

  it('keeps one request a verifier, a few in all, and stops fetching for strangers after twenty in ten minutes', async () => {
    const w = world(); await w.receive(); await w.receive();
    expect(await w.list()).toHaveLength(1);
    for (let i = 0; i < 18; i++) await w.ports.waiting({ action: 'admit' });
    const before = w.fetched.length;
    expect(await w.receive()).toBe(false);
    expect(w.fetched.length).toBe(before);
    const [r] = (await w.ports.waiting({ action: 'list' })).waiting!;
    for (let i = 0; i < 9; i++) await w.ports.waiting({ action: 'put', request: { ...r!.request, did: 'did:web:v' + i + '.example' } });
    expect((await w.ports.waiting({ action: 'list' })).waiting).toHaveLength(8);
    expect((await waitingRequests({ get: async () => structuredClone(w.store.get('holder.credential.requests')) as never, put: async () => undefined }, { action: 'list' }, NOW + 601)).waiting).toEqual([]);
  });

  it('a request the named verifier did not sign is never put to the person', async () => {
    const w = world(); const q = await w.asker.ask(w.did, BOTH); const other = LocalEs256Signer.generate();
    const ports = { ...w.ports, resolveDid: async () => ({ id: DID, verificationMethod: [{ id: DID + '#k1', type: 'JsonWebKey', controller: DID, publicKeyJwk: other.publicJwk() }], assertionMethod: [DID + '#k1'], authentication: [DID + '#k1'] }) };
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await receiveCredentialRequest(q.authorizationRequest, ports)).toBe(false);
    expect(await w.list()).toEqual([]);
  });
});

describe('the parts around it', () => {
  it('reads only what was asked for, and an expired credential is not held', async () => {
    const estate = vi.fn(async () => ({ held: { credential: credential(MEMBER, 'x') } })), federated = vi.fn(async () => ({ NameRegistered: { held: { credential: credential(NAME, 'x', NOW - 1) } } }));
    expect(Object.keys(await heldCredentials([MEMBER], NAME, { estate, federated }))).toEqual([MEMBER]);
    expect(federated).not.toHaveBeenCalled();
    expect(await heldCredentials([NAME, 'urn:other:Thing'], NAME, { estate, federated })).toEqual({});
  });
  it('reaches public https addresses only, follows nothing and reads a little', async () => {
    const f = vi.fn(async () => new Response('x'.repeat(70_000)));
    const p = publicVerifierPorts(f as never);
    for (const u of ['http://v.example/a', 'https://localhost/a', 'https://10.0.0.1/a', 'https://v.example:8443/a', 'https://u:p@v.example/a', 'https://a.internal/']) await expect(p.fetch(u, {})).rejects.toThrow('verifier_not_public');
    expect(f).not.toHaveBeenCalled();
    await expect(p.fetch('https://v.example/a', { redirect: 'follow' })).rejects.toThrow('verifier_answer_too_large');
    expect(f.mock.calls[0]![1 as never]).toMatchObject({ redirect: 'manual' });
  });
  it('is off unless every part is configured, and then the card says so once', () => {
    const all = { CREDENTIAL_PRESENTATION: JSON.stringify({ actor: ACTOR, publicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' } }), CREDENTIAL_PRESENTER: { fetch: async () => new Response() }, CREDENTIAL_PRESENTER_TOKEN: 't' };
    expect(presentationSettings(all)).toMatchObject({ actor: ACTOR });
    for (const k of Object.keys(all)) expect(presentationSettings({ ...all, [k]: undefined })).toBeNull();
    const card = { capabilities: { extensions: [{ uri: 'a' }] } };
    expect(withCredentialRequests(card, false)).toBe(card);
    const on = withCredentialRequests(card, true);
    expect(on.capabilities.extensions).toHaveLength(2);
    expect(withCredentialRequests(on, true)).toBe(on);
  });
  it('a presenter’s token gets presentation evidence and nothing else, and no other token gets it', async () => {
    const w = world(), base = releaseFixture(() => NOW, []);
    const good = { digest: '0x' + 'a'.repeat(64), venue: 'decentralized_identifier:did:web:v.example', request: '0x' + 'b'.repeat(64), holder: at('8'), until: NOW + 300 };
    await expect(w.release.presentation(TOKEN, good)).resolves.toMatchObject({ expiresAt: NOW + 30 });
    await expect(w.release.presentation('Q'.repeat(48), good)).rejects.toThrow('release_refused');
    await expect(base.signer.presentation(TOKEN, good)).rejects.toThrow('release_refused');
    await expect(w.release.issuance(TOKEN, { claims: {}, until: NOW + 300 })).rejects.toThrow('release_refused');
    await expect(w.release.revision(TOKEN, { sequence: 1, digest: good.digest })).rejects.toThrow('release_refused');
    for (const bad of [{ ...good, venue: 'https://v.example' }, { ...good, digest: 'x' }, { ...good, request: undefined }, { ...good, holder: at('8') + '0' }, { ...good, until: NOW }, { ...good, issuer_key_id: 'issuer-key:x' }, null])
      await expect(w.release.presentation(TOKEN, bad)).rejects.toThrow('release_refused');
    const row = { estate: 'hope', tokenHash: tokenHashOf(TOKEN), validFrom: 1, expiresAt: NOW };
    expect(releaseSignerConfig({ ...base.config, presenters: [row] }).presenters).toEqual([row]);
    for (const presenters of [[row, { ...row, tokenHash: 'a'.repeat(64) }], [row, { ...row, estate: 'two' }], [{ ...row, extra: 1 }], [{ ...row, expiresAt: 1 }], {}]) expect(() => releaseSignerConfig({ ...base.config, presenters })).toThrow('release_not_configured');
    expect(RELEASE_PRESENTATION_PATH).not.toBe(RELEASE_ISSUANCE_PATH);
    const r = await releaseSignerRequest(new Request(RELEASE_SIGNER_ORIGIN + RELEASE_PRESENTATION_PATH, { method: 'POST', headers: { 'x-ap-authorization': 'Bearer ' + TOKEN, 'content-type': 'application/json' }, body: JSON.stringify(good) }), () => w.release);
    expect(r.status).toBe(200);
  });
  it('the presenter answers only its own caller, on its own address', async () => {
    const w = world(); vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const call = (over: { url?: string; headers?: Record<string, string>; config?: object } = {}) => presenterRequest(new Request(over.url ?? PRESENTER_URL, { method: 'POST', body: '{}',
      headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json', ...over.headers } }), () => ({ ...w.config, ...over.config }), () => { throw Error('ports_reached'); });
    expect(await (await call()).json()).toEqual({ error: 'ports_reached' });
    for (const bad of [{ url: PRESENTER_URL + '/x' }, { headers: { authorization: 'Bearer ' + 'Q'.repeat(48) } }, { headers: { origin: 'https://x.example' } }, { config: { caller: { ...w.config.caller, expiresAt: NOW - 1 } } }])
      expect(await (await call(bad)).json()).toEqual({ error: 'presentation_refused' });
    expect(presentationKeyPurpose('hope')).toBe('presentation-key:hope-home-1');
  });
});
