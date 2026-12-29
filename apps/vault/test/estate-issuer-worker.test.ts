// THE ESTATE ISSUER THROUGH ITS WORKER ENTRYPOINT AND ITS CLOCK, over fakes for everything outside the Worker: two
// chains with their finality services, the observer, the town's accreditation walk and the issuer agent's sender. The
// vault is the real encrypted store on node:sqlite. Nothing here calls a network or a key service.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { credentialDigestOf as digest, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { decodeFunctionData, type Hex } from 'viem';
import { verifyStatusRevision } from '@agenticprimitives/verifiable-credentials';
import { LocalEs256Signer, p256JwkThumbprint } from '@agenticprimitives/key-custody';
import { estateIssuerFacet, type EstateIssuerV1 } from '@ap-home/shared/estate-issuer';
import { forgetInventories } from '../src/credential-status-acts.js';
import { estateIssuerWorker, type EstateIssuerEnv, type ListPublisherSeams } from '../src/estate-issuer-worker.js';
import { createEstatePublication, createRevisionBroker, ESTATE_PUBLICATION_PATH, ledgerAllows, revisionCommitment, type EstatePublicationPorts, type PublicationSignRequest, type RevisionBrokerPins } from '../../agent-runtime/src/evidence/estate-publication-broker.js';
import { statusCommitmentCall } from '../src/issuer-publication-journal.js';
import { estateIssuerPins, type EstateIssuerPins } from '../src/estate-issuer-composition.js';
import * as reservedEvidence from '../../agent-runtime/src/reserved-evidence.js';
import { ESTATE_CREDENTIAL_TYPES, estateCredentialType } from '../../agent-runtime/src/estate-credential-types.js';
import { estateCredential } from '../../agent-runtime/src/estate-membership-issuer.js';
import { mailboxReceiptSigningInput, type MailboxChallengeReceiptV1 } from '@ap-home/shared/mailbox-receipt';
import { pinnedChainPort } from '@ap-home/shared/verified-chain';
import { createIssuerSender, senderCaller } from '../../agent-runtime/src/issuer-sender.js';
import { chainSim, rpcResponse, SIM_ABI } from './support/chain-sim.js';
import { directSigner, issuePinsFixture, releaseFixture, RELEASE_REVISION } from '../../agent-runtime/test/helpers/direct-signer.js';
import { estateSignerConfig } from '../../agent-runtime/src/evidence/estate-signer.js';
import { sqliteAvailable, sqliteVault } from './support/sqlite-vault.js';

const T0 = 1_800_000_000_000;
const hex = (c: string, n = 40) => ('0x' + c.repeat(n)) as `0x${string}`;
const sha = (c: string) => 'sha256:' + c.repeat(64);
const b64u = (b: Uint8Array | string) => Buffer.from(b).toString('base64url');
const tokens = { caller: 'r'.repeat(43), approver: 'a'.repeat(43), operator: 'o'.repeat(43) };
const sha256 = async (s: string) => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))).toString('hex');
const issuer = hex('1'), member = hex('3'), eoa = hex('7'), observerAccount = hex('b');
const caip = 'eip155:41:' + issuer, observerId = 'eip155:42:' + observerAccount;
const opened: ReturnType<typeof sqliteVault>[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(T0); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); for (const d of opened.splice(0)) d.sqlite.close(); });

async function world(change: Partial<EstateIssuerEnv> = {}, seams: ListPublisherSeams = {}, ap1 = false) {
  const chainId = ap1 ? 3432073 : 41;
  const issuer = ap1 ? '0x9b3dee9f4efef3f0e3710afb9c1994990e5a9799' as const : hex('1');
  const estate = ap1 ? 'ap1-estate' : 'hope';
  const origin = ap1 ? 'https://ap1.agenticprimitives.net' : 'https://home.hope.example';
  const store = sqliteVault();
  opened.push(store);
  const town = chainSim(chainId, 'ep_town', T0 / 1000 - 5), commons = chainSim(42, 'ep_commons', T0 / 1000 - 5);
  town.s.custodians.add(eoa);
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', keys.publicKey) as { kty: 'EC'; crv: 'P-256'; x: string; y: string };
  const pins: EstateIssuerPins = {
    estate, estateName: ap1 ? 'AP1' : 'Hope', homeOrigin: origin, chainId, issuer, keyId: 'issuer-key:vc-jose:' + estate + '-connect-1', akcsKeyId: 'k',
    facets: ['issuer-key:vc-jose:' + estate + '-connect-1', 'issuer-key:sd-jwt:' + estate + '-connect-1'], publicKeyJwk: { kty, crv, x, y },
    resolver: hex('2'), predicate: hex('1', 64) as Hex32, entryPoint: hex('e'), observerId, townEpoch: 'ep_town', commonsEpoch: 'ep_commons',
    callerSha256: await sha256(tokens.caller), approverSha256: await sha256(tokens.approver), operatorSha256: await sha256(tokens.operator),
    accreditation: { uid: hex('5', 64) as Hex32, chainId }, rootDigest: hex('6', 64) as Hex32,
  };
  // What leaves the Worker, by destination. The silent-issuance gate compares these before and after an issuance.
  const out = { observer: [] as { path: string; body: string }[], sent: [] as string[], accreditation: 0, opens: [] as string[] };
  const reading = { at: 0, readback: null as null | Record<string, unknown>, skewMs: 0, silent: false };
  // `settles`: the sender resolves once its operation is mined and the verified head has reached it (the real
  // sender's usual answer). False: it gives up waiting, so the host learns the outcome only from a later read.
  const sender = { settles: true };
  const observer = (path: string, body: string) => {
    out.observer.push({ path, body });
    const q = JSON.parse(body) as { issuer: string; sequence: number; commitment: string };
    if (reading.silent || Object.keys(q).join() !== 'issuer,sequence,commitment' || q.commitment !== town.commitment()) return new Response(null, { status: 404 });
    const now = Date.now(), sec = Math.floor(now / 1000);
    if (path === '/v1/observe') {
      // One reading is kept for 110 s; asking earlier returns the same one.
      if (!reading.readback || reading.readback.sequence !== q.sequence || now - reading.at > 110_000) {
        reading.at = now;
        reading.readback = { type: 'IssuerStatusReadbackV1', issuer: q.issuer, sequence: q.sequence, revisionDigest: sha('1'),
          listDigests: { revocation: sha('2'), suspension: sha('3'), token: sha('4') }, issuedAt: sec - 10, expiresAt: sec + 600, observedAtMs: now };
      }
      return Response.json(reading.readback);
    }
    if (!reading.readback) return new Response(null, { status: 404 });
    const observedAtMs = (reading.readback.observedAtMs as number) + reading.skewMs;
    return Response.json({ type: 'IssuerPublicationObservationV1', issuer: q.issuer, observerId, sequence: q.sequence, receiptDigest: digest(reading.readback),
      observedAtMs, freshUntilMs: observedAtMs + 300_000, signature: '0x' + '11'.repeat(65) });
  };
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (input === 'https://town-rpc.example') return rpcResponse(town, init);
    if (input === 'https://commons-rpc.example') return rpcResponse(commons, init);
    if (input.startsWith('https://observer.example/')) return observer(input.slice('https://observer.example'.length), String(init?.body));
    throw Error('unexpected fetch ' + input);
  });
  const storage = new Map<string, unknown>();
  let alarm: number | null = null;
  const ctxDo = { storage: { get: async (k: string) => storage.get(k), put: async (k: string, v: unknown) => { storage.set(k, structuredClone(v)); }, delete: async (k: string) => storage.delete(k),
    getAlarm: async () => alarm, setAlarm: async (at: number) => { alarm = at; } } };
  // The store stamps a row with the database's own clock, which a test cannot move. Here a row's time is the test's.
  const written = new Map<string, number>();
  const stamped = { ...store.vault,
    writeGuarded: async (...args: Parameters<typeof store.vault.writeGuarded>) => { await store.vault.writeGuarded(...args); written.set(args[1], Date.now()); },
    livePrefix: async (o: string, prefix: string) => (await store.vault.livePrefix(o, prefix)).map((r) => ({ ...r, updated_at: new Date(written.get(r.resource) ?? 0).toISOString() })),
  } as typeof store.vault;
  const made = estateIssuerWorker<EstateIssuerEnv>(async (_env, owner, resource, op) => {
    if (owner !== issuer) throw Error('issuer_vault_key_unauthorized');
    out.opens.push(op + ' ' + resource);
    return stamped;
  }, { wait: async () => {}, ...seams });
  const env: EstateIssuerEnv = {
    ESTATE_ID: estate, CHAIN_ID: String(chainId), ESTATE_ISSUER_HOST: JSON.stringify(pins), RPC_URL: 'https://town-rpc.example', COMMONS_RPC_URL: 'https://commons-rpc.example',
    TOWN_FINALITY: town.finality, COMMONS_FINALITY_URL: undefined, COMMONS_FINALITY: commons.finality, ISSUER_OBSERVER_URL: 'https://observer.example',
    MEMBERSHIP_ACCREDITATION: { resolve: async (q) => { out.accreditation++; return q.rootDigest === pins.rootDigest ? { decision: 'accredited', root: { digest: pins.rootDigest } } : null; } },
    ISSUER_SENDER: { send: async (input) => {
      const call = decodeFunctionData({ abi: SIM_ABI, data: input.data as `0x${string}` });
      if (input.sender !== issuer || input.to !== pins.resolver || call.functionName !== 'setBytes32Property' || BigInt(input.nonce) !== town.s.nonce) throw Error('refused');
      out.sent.push(call.args[2] as string);
      town.set(call.args[2] as `0x${string}`, Math.floor(Date.now() / 1000));
      // A sender that does not see its operation settle answers nothing the host can use: the outcome is unknown.
      if (!sender.settles) throw Error('issuer_sender_unavailable');
    } },
    ...change,
  };
  // The Durable Object namespace: one object per issuer, the same instance for every stub.
  type Clock = { alarm(): Promise<void>; ensure(): Promise<number>; read(): Promise<Record<string, unknown>>; verdict(d: Hex32): Promise<unknown>;
    published(): Promise<{ sequence: number; lists: Record<string, string>; revision: string; validFrom: number; validUntil: number } | null>; lists(): Promise<Record<string, unknown> | null> };
  let clock: Clock;
  env.ISSUER_CLOCK = { idFromName: (name: string) => name, get: () => clock } as never;
  clock = new made.IssuerPublicationClock(ctxDo as never, env) as unknown as Clock;
  /** A deploy with changed settings: a new instance of the clock over the same durable state. */
  const redeploy = (change: (e: EstateIssuerEnv) => void) => { change(env); clock = new made.IssuerPublicationClock(ctxDo as never, env) as unknown as Clock; };
  const waiting: Promise<unknown>[] = [];
  // As it is installed: the entrypoint hands each step to this Worker's own placed `fetch` handler (spec 466 L50).
  env.ISSUER_PLACED = { fetch: async (request) => (await made.placed(request, env, (p) => { waiting.push(p); })) ?? new Response(null, { status: 404 }) };
  const host = () => new made.EstateMembershipHost({ waitUntil: (p: Promise<unknown>) => { waiting.push(p); } } as never, env) as unknown as {
    fetch(request: Request): Promise<Response>;
    open(p: unknown, token: string): Promise<{ state: string }>; advance(operation: string, token: string): Promise<{ state: string }>;
    kept(operation: string, token: string): Promise<{ connection: { member: string } } | null>;
    read(token: string): Promise<{ issuer: { enrolled: boolean; founded: boolean; sequence: number | null }; clock: Record<string, unknown> | null }>;
    enrol(token: string): Promise<{ state: string }>;
  };
  const post = (path: string, body: unknown, token: string, headers: Record<string, string> = {}) =>
    host().fetch(new Request('https://estate-membership-issuer.internal' + path, { method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }));
  /** Time passes: both chains make a block, as an idle town does every minute. */
  const pass = (ms: number) => { vi.setSystemTime(Date.now() + ms); const s = Math.floor(Date.now() / 1000); town.advance(s); commons.advance(s); };
  const tick = async () => { pass(120_000); await clock.alarm(); return clock.read(); };
  const sign = async (credential: Record<string, unknown>) => {
    const input = b64u(JSON.stringify({ alg: 'ES256', typ: 'vc+jwt' })) + '.' + b64u(JSON.stringify(credential));
    return input + '.' + b64u(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(input))));
  };
  const settings = { estate: pins.estate, estateName: pins.estateName, homeOrigin: pins.homeOrigin, chainId, issuer, keyId: pins.keyId, akcsKeyId: 'k' };
  /** The runtime's part: open, sign the credential the records require, hand it back. */
  type Issued = { status: number; state: string; operation?: string; credential?: string };
  async function issue(to: string = member, operation: Hex32 = hex('a', 64) as Hex32): Promise<Issued> {
    const at = Math.floor(Date.now() / 1000);
    const openedReply = await post('/v1/estate-membership/open', { member: to, custody: { kind: 'eoa', address: eoa }, operation, observedAt: at, expiresAt: at + 300 }, tokens.caller);
    if (openedReply.status !== 200) return { status: openedReply.status, state: 'refused' };
    const reply = await openedReply.json() as { state: string; connection: { member: string; operation: string; observedAt: number }; slots: { list: string; index: number }[] };
    if (reply.state !== 'open') return { status: 200, ...reply };
    const credential = await sign(estateCredential(ESTATE_CREDENTIAL_TYPES.member, settings, reply.connection, reply.slots));
    const recorded = await post('/v1/estate-membership/record', { operation: reply.connection.operation, credential }, tokens.caller);
    return { status: recorded.status, ...(await recorded.json() as { state: string; credential?: string }), operation: reply.connection.operation };
  }
  // The world's sender resolves once its operation is mined and the verified head has reached it, so the submitter's
  // read after the send finds the commitment final: one call enrols (spec 466 L12). A second call changes nothing.
  const enrol = async () => {
    expect(await (await post('/v1/estate-issuer/enrol', {}, tokens.operator)).json()).toEqual({ state: 'enrolled', sequence: 1 });
    pass(5_000);
    expect(await (await post('/v1/estate-issuer/enrol', {}, tokens.operator)).json()).toEqual({ state: 'enrolled', sequence: 1 });
  };
  /** The email row, as the runtime relays it: the challenge service's receipt opens it, the same key signs. */
  async function issueEmail(receipt: string, to: string = member, operation: Hex32 = hex('c', 64) as Hex32): Promise<Issued> {
    const at = Math.floor(Date.now() / 1000);
    const openedReply = await post('/v1/estate-membership/open', { type: 'email', member: to, receipt, operation, observedAt: at, expiresAt: at + 300 }, tokens.caller);
    if (openedReply.status !== 200) return { status: openedReply.status, state: 'refused' };
    const reply = await openedReply.json() as { state: string; connection: { member: string; operation: string; observedAt: number }; slots: { list: string; index: number }[] };
    if (reply.state !== 'open') return { status: 200, ...reply };
    const credential = await sign(estateCredential(ESTATE_CREDENTIAL_TYPES.email, settings, reply.connection, reply.slots));
    const recorded = await post('/v1/estate-membership/record', { operation: reply.connection.operation, credential }, tokens.caller);
    return { status: recorded.status, ...(await recorded.json() as { state: string; credential?: string }), operation: reply.connection.operation };
  }
  const outside = () => ({ commitment: town.commitment(), sent: out.sent.length, observer: out.observer.length, commons: commons.s.calls.length,
    schedule: JSON.stringify(store.sqlite.prepare("SELECT rev FROM vault_objects WHERE resource LIKE '%credential.publication:journal:%'").all()) });
  return { sign, settings, clockStore: storage, store, town, commons, pins, out, reading, sender, env, made, clock: () => clock, redeploy, host, post, pass, tick, issue, issueEmail, enrol, outside, waiting, alarmAt: () => alarm };
}

describe.runIf(sqliteAvailable)('the estate issuer through its Worker entrypoint', () => {
  it('serves the runtime’s three calls by service binding under the runtime’s own token, and nothing else', async () => {
    const w = await world();
    await w.enrol();
    await w.tick();
    const at = Math.floor(Date.now() / 1000);
    const proposal = { member, custody: { kind: 'eoa', address: eoa }, operation: hex('a', 64), observedAt: at, expiresAt: at + 300 };
    // Another origin, another method, a browser's headers, the wrong token, the operator's token on the runtime's path.
    const refused: Promise<Response>[] = [
      w.host().fetch(new Request('https://vault.example/v1/estate-membership/open', { method: 'POST', headers: { authorization: 'Bearer ' + tokens.caller, 'content-type': 'application/json' }, body: JSON.stringify(proposal) })),
      w.host().fetch(new Request('https://estate-membership-issuer.internal/v1/estate-membership/open', { headers: { authorization: 'Bearer ' + tokens.caller } })),
      w.post('/v1/estate-membership/open', proposal, tokens.caller, { origin: 'https://home.hope.example' }),
      w.post('/v1/estate-membership/open', proposal, 'x'.repeat(43)),
      w.post('/v1/estate-membership/open', proposal, tokens.operator),
      w.post('/v1/estate-membership/approval', { operation: proposal.operation }, tokens.caller),
      w.post('/v1/estate-issuer/status', {}, tokens.caller),
      w.post('/v1/estate-issuer/enrol', {}, tokens.approver),
    ];
    for (const r of await Promise.all(refused)) { expect(r.status).toBe(403); expect(await r.json()).toEqual({ error: 'membership_issue_refused' }); }
    const open = await w.post('/v1/estate-membership/open', proposal, tokens.caller);
    expect(open.status).toBe(200);
    expect(open.headers.get('cache-control')).toBe('private, no-store');
    expect(await open.json()).toMatchObject({ state: 'open', connection: { estate: 'hope', chainId: 41, member, operation: proposal.operation } });
    // The same calls as RPC methods, each under its caller's own token.
    expect(await w.host().open(proposal, tokens.caller)).toMatchObject({ state: 'open' });
    await expect(w.host().open(proposal, tokens.operator)).rejects.toThrow('membership_issue_refused');
    expect((await w.host().kept(proposal.operation, tokens.approver))?.connection.member).toBe(member);
    await expect(w.host().kept(proposal.operation, tokens.caller)).rejects.toThrow('membership_issue_refused');
    await expect(w.host().read(tokens.caller)).rejects.toThrow('membership_issue_refused');
    // Every record operation went through the vault's own gate, for the issuer as owner, one resource at a time.
    expect(w.out.opens.length).toBeGreaterThan(10);
    expect(w.out.opens.every((o) => /^(read|write) vault:credential\.(publication|status|issued):/.test(o))).toBe(true);
  });

  it('refuses everything when the host is not configured, or its vault is not the issuer’s external one', async () => {
    const none = await world({ ESTATE_ISSUER_HOST: undefined });
    expect((await none.post('/v1/estate-issuer/status', {}, tokens.operator)).status).toBe(403);
    const w = await world();
    const locked = estateIssuerWorker<EstateIssuerEnv>(async () => { throw Error('issuer_vault_key_unauthorized'); });
    const host = new locked.EstateMembershipHost({ waitUntil() {} } as never, w.env) as unknown as { enrol(token: string): Promise<unknown> };
    await expect(host.enrol(tokens.operator)).rejects.toThrow('issuer_vault_key_unauthorized');
    expect(w.out.sent).toEqual([]);
    for (const bad of [{ tickMs: 180_000 }, { observerId: 'eip155:41:' + observerAccount }, { approverSha256: w.pins.callerSha256 }, { extra: 1 }])
      expect(() => estateIssuerPins(JSON.stringify({ ...w.pins, ...bad }))).toThrow(/issuer_host_not_configured|publication_clock_invalid/);
  });

  it('enrols at sequence 1 by the operator’s act: one commitment, sent once, final only at a verified head', async () => {
    const w = await world();
    w.sender.settles = false;
    expect(await w.host().read(tokens.operator)).toMatchObject({ issuer: { enrolled: false, founded: false, sequence: null } });
    expect(await w.host().enrol(tokens.operator)).toEqual({ state: 'pending' });       // recorded, then sent
    expect(w.out.sent).toHaveLength(1);
    // The commitment is mined, but the finality service has no verified head: the node's own latest block is not asked.
    w.town.s.down = true;
    expect(await w.host().enrol(tokens.operator)).toEqual({ state: 'pending' });
    w.pass(5_000);
    expect(await w.host().enrol(tokens.operator)).toEqual({ state: 'pending' });
    expect(w.out.sent).toHaveLength(1);
    w.town.s.down = false;
    expect(await w.host().enrol(tokens.operator)).toEqual({ state: 'enrolled', sequence: 1 });
    expect(await w.host().enrol(tokens.operator)).toEqual({ state: 'enrolled', sequence: 1 });
    expect(w.out.sent).toHaveLength(1);
    expect(w.out.observer).toEqual([]);
    expect(await w.host().read(tokens.operator)).toMatchObject({ issuer: { enrolled: true, founded: false, sequence: 1 } });
  // While the finality service has no head, every read asks it three times, a pause apart.
  }, 20_000);

  it('the clock enrols by itself only while the operator’s switch is open', async () => {
    const closed = await world();
    await closed.tick();
    expect(closed.out.sent).toEqual([]);
    const w = await world({ ISSUER_ENROLMENT: 'open' });
    w.sender.settles = false;
    expect(await w.tick()).toMatchObject({ lastTick: { state: 'pending' }, lastError: 'enrolment_pending' });
    expect(w.out.sent).toHaveLength(1);
    expect(await w.tick()).toMatchObject({ lastTick: { state: 'observed', sequence: 1 }, lastError: null });
    expect(w.out.sent).toHaveLength(1);
  });

  it('the clock runs with nothing issued: it asks the observer for the read-back, then the witness, and tells it three things', async () => {
    const w = await world();
    await w.enrol();
    const first = await w.tick();
    expect(first).toMatchObject({ everyMs: 120_000, ticks: 1, lastTick: { state: 'observed', sequence: 1 }, lastError: null, lastObservation: { sequence: 1 } });
    expect(w.alarmAt()! % 120_000).toBe(0);
    expect(w.out.observer[0]!.path).toBe('/v1/observe');
    expect(w.out.observer[1]!.path).toBe('/v1/observation');
    for (const call of w.out.observer) expect(JSON.parse(call.body)).toEqual({ issuer: caip, sequence: 1, commitment: w.town.commitment() });
    expect(JSON.stringify(w.out.observer)).not.toMatch(/count|inventoryDigest/);
    // Nothing was issued, so there is no successor head: the chain does not move, and the clock keeps confirming.
    const sent = w.out.sent.length;
    for (let i = 0; i < 3; i++) expect(await w.tick()).toMatchObject({ lastTick: { state: 'observed', sequence: 1 }, lastError: null });
    expect(w.out.sent).toHaveLength(sent);
    expect((await w.host().read(tokens.operator)).issuer).toMatchObject({ founded: false, schedule: { empty: true } });
  });

  it('issuance is silent outside the estate: no transaction, no observer call, no Commons read, no journal write', async () => {
    const w = await world();
    await w.enrol();
    await w.tick();
    const before = w.outside();
    const issued = await w.issue();
    expect(issued).toMatchObject({ status: 200, state: 'delivered' });
    expect(issued.credential!.split('.')).toHaveLength(3);
    expect(w.outside()).toEqual(before);
    expect(await (await w.post('/v1/estate-membership/advance', { operation: issued.operation }, tokens.caller)).json()).toMatchObject({ state: 'delivered' });
    expect(w.outside()).toEqual(before);
    expect((await w.host().read(tokens.operator)).issuer.founded).toBe(true);
    // The next ticks inside the period change nothing on chain either; the head moves at the period boundary.
    await w.tick();
    expect(w.town.commitment()).toBe(before.commitment);
    w.pass(3_600_000);
    w.sender.settles = false;
    expect(await w.tick()).toMatchObject({ lastTick: { state: 'pending' } });           // sent; final at the next verified head
    expect(w.out.sent).toHaveLength(before.sent + 1);
    expect(await w.tick()).toMatchObject({ lastTick: { state: 'observed', sequence: 2 }, lastPublication: { sequence: 2 }, lastError: null });
  });

  it('the hourly act is final in its own tick when the sender saw it settle (spec 466 L12)', async () => {
    // The sender resolves with the operation mined and the verified head at its block: the tick that began the
    //    act reads the chain once more, finalizes, publishes and is observed. One run, one transaction.
    const one = await world();
    await one.enrol();
    await one.tick();
    expect(await one.issue()).toMatchObject({ state: 'delivered' });
    one.pass(3_600_000);
    const sent = one.out.sent.length;
    expect(await one.tick()).toMatchObject({ lastTick: { state: 'observed', sequence: 2 }, lastPublication: { sequence: 2 }, lastError: null });
    expect(one.out.sent).toHaveLength(sent + 1);
  });

  it('an hourly act the sender did not see settle is carried by the run between ticks, not left for the next tick (spec 466 L12)', async () => {
    // The sender gave up waiting. The tick ends `pending`, and the clock arms the run between ticks, which finds the
    // commitment final, finalizes the SAME act and is observed. Nothing is sent a second time, and the tick after it
    // keeps its scheduled time.
    const two = await world();
    await two.enrol();
    await two.tick();
    const waiting = await two.issue();
    expect(waiting).toMatchObject({ state: 'delivered' });
    two.pass(3_600_000);
    two.sender.settles = false;
    const before = two.out.sent.length;
    expect(await two.tick()).toMatchObject({ lastTick: { state: 'pending' }, lastRetry: null });
    const tickAt = two.alarmAt()!;
    expect(tickAt - Date.now()).toBe(12_000);                       // the run between ticks, not the next tick
    // While the act awaits the chain there is no final head to reserve a slot under: nothing new is opened, and the
    // answer is "not yet", not a refusal (spec 466 L6).
    two.town.s.custodians.add(hex('8'));
    expect(await two.issue(hex('4'), hex('b', 64) as Hex32)).toMatchObject({ state: 'not_yet', reason: 'head_not_final' });
    two.pass(12_000);
    await two.clock().alarm();
    expect(await two.clock().read()).toMatchObject({ lastTick: { state: 'pending' }, lastRetry: { attempt: 1, state: 'observed' },
      lastObservation: { sequence: 2 }, lastError: null, outcomes: { byRetry: 1 } });
    expect(two.out.sent).toHaveLength(before + 1);
    expect(two.alarmAt()! % 120_000).toBe(0);
    expect(await two.issue(hex('4'), hex('b', 64) as Hex32)).toMatchObject({ state: 'delivered' });
  });

  it('negative twin: an issuance cannot move the journal, and without the clock’s verdict nothing is delivered', async () => {
    const w = await world();
    await w.enrol();
    // No tick yet: there is no confirmed observation, and an issuance does not go and get one.
    const waiting = await w.issue();
    expect(waiting).toMatchObject({ status: 200, state: 'pending' });
    expect(w.out.observer).toEqual([]);
    expect(w.commons.s.calls).toEqual([]);
    // The harness's journal, reached as an issuance reaches it (not the clock, not the operator): reading is allowed,
    // an act is denied. The per-issuance behaviour of the merged code would need exactly this act.
    const { composeEstateIssuer } = await import('../src/estate-issuer-composition.js');
    const { estateIssuerPorts } = await import('../src/estate-issuer-worker.js');
    const issuer1 = composeEstateIssuer(estateIssuerPorts(w.env, async () => w.store.vault, { get: async () => null, put: async () => {} }));
    expect((await issuer1.journal.readFinalizedHead(caip))?.head.sequence).toBe(1);
    await expect(issuer1.journal.begin(hex('9', 64) as Hex32, 1)).rejects.toThrow('journal_denied');
    expect(w.out.sent).toHaveLength(1);
    // The clock's first act takes the waiting origin into head 2 (a clock that has never run has no period behind
    // it; a deployed clock runs from enrolment, before anybody is issued anything). While that act is between its
    // first write and finality nothing is delivered; once the head is final and observed, the same issuance is
    // delivered under the verdict the clock kept.
    w.sender.settles = false;
    expect(await w.tick()).toMatchObject({ lastTick: { state: 'pending' } });
    expect(await w.host().advance(waiting.operation!, tokens.caller)).toMatchObject({ state: 'pending' });
    expect(await w.tick()).toMatchObject({ lastTick: { state: 'observed', sequence: 2 } });
    expect(await w.host().advance(waiting.operation!, tokens.caller)).toMatchObject({ state: 'delivered' });
    // The verdict ages out: with the observer silent, the clock cannot renew it and delivery stops.
    w.reading.silent = true;
    for (let i = 0; i < 3; i++) await w.tick();
    expect(await w.clock().read()).toMatchObject({ lastTick: { state: 'published', sequence: 2 }, lastError: 'observer_no_readback' });
    w.town.s.custodians.add(hex('8'));
    expect(await w.issue(hex('4'), hex('b', 64) as Hex32)).toMatchObject({ state: 'pending' });
  });

  it('verifies a witness once per tick, and every later question in the tick is answered with that verdict (spec 466 L3)', async () => {
    const w = await world();
    await w.enrol();
    const asked = () => w.out.observer.filter((c) => c.path === '/v1/observation').length;
    const signatureChecks = () => w.commons.s.calls.filter((c) => /eth_call/.test(JSON.stringify(c))).length;
    for (let i = 1; i <= 3; i++) {
      const before = { asked: asked(), checks: signatureChecks() };
      expect(await w.tick()).toMatchObject({ lastTick: { state: 'observed', sequence: 1 }, lastError: null });
      // One witness request and one ERC-1271 check: the receipt store (before and after its write), the journal's
      // confirmation and the confirmed-head read all compared the one verdict.
      expect({ asked: asked() - before.asked, checks: signatureChecks() - before.checks }).toEqual({ asked: 1, checks: 1 });
    }
  });

  it('keeps a verdict per reading: a new reading whose confirmation stops does not end delivery under the one before (spec 466 L1)', async () => {
    const w = await world();
    await w.enrol();
    await w.tick();
    const first = digest(w.reading.readback!) as Hex32;
    // The next tick reads again (the observer keeps a reading 110 s), verifies the new witness, and then cannot
    // write the journal's confirmation.
    const write = w.store.vault.writeGuarded.bind(w.store.vault);
    let refuse = true;
    w.store.vault.writeGuarded = (async (owner: string, resource: string, data: unknown, cond: never) => {
      if (refuse && resource.includes('credential.publication:journal:')) throw Error('storage');
      return write(owner as never, resource, data as never, cond);
    }) as never;
    const stopped = await w.tick();
    const second = digest(w.reading.readback!) as Hex32;
    expect(second).not.toBe(first);
    expect(stopped).toMatchObject({ lastTick: { state: 'published', sequence: 1 }, lastError: 'journal_write_refused' });
    // Both verdicts are kept. The journal still names the first reading, and an issuance is delivered under it.
    expect(await w.clock().verdict(first)).toMatchObject({ receiptDigest: first });
    expect(await w.clock().verdict(second)).toMatchObject({ receiptDigest: second });
    expect(await w.issue()).toMatchObject({ status: 200, state: 'delivered' });
    // The clock runs the confirmation again 12 s later, without waiting for the next tick, and it holds.
    expect(stopped.nextTickAtMs).toBe(Date.now() + 12_000);
    refuse = false;
    const requests = w.out.observer.length, sent = w.out.sent.length;
    w.pass(12_000);
    await w.clock().alarm();
    const retried = await w.clock().read();
    expect(retried).toMatchObject({ ticks: 2, lastTick: { state: 'published' }, lastRetry: { attempt: 1, state: 'observed' }, lastError: null,
      lastObservation: { sequence: 1, atMs: Date.now() }, outcomes: { observed: 1, byRetry: 1, unconfirmed: 0 }, refusals: { journal_write_refused: 1 } });
    expect((retried.nextTickAtMs as number) % 120_000).toBe(0);
    // The retry asked the observer for the same reading and its witness, and sent nothing to the chain.
    expect(w.out.observer.slice(requests).map((c) => c.path)).toEqual(['/v1/observe', '/v1/observation']);
    expect(digest(w.reading.readback!)).toBe(second);
    expect(w.out.sent).toHaveLength(sent);
    // A verdict past its own limit is not an answer, whoever asks.
    w.pass(300_000);
    w.reading.silent = true;
    w.town.s.custodians.add(hex('8'));
    expect(await w.issue(hex('4'), hex('b', 64) as Hex32)).toMatchObject({ state: 'pending' });
  });

  it('says a witness dated after its own clock by its own word, and keeps the earlier confirmation until a new one holds', async () => {
    const w = await world();
    await w.enrol();
    await w.tick();
    const kept = await w.clock().read();
    w.pass(60_000);                                   // the reading is past 110 s: the observer reads again
    w.reading.skewMs = 30_000;                        // and its clock is ahead of the vault's
    expect(await w.tick()).toMatchObject({ lastTick: { state: 'published', sequence: 1 }, lastError: 'observer_clock_ahead', lastObservation: kept.lastObservation });
    w.reading.skewMs = 0;
    w.pass(180_000);
    expect(await w.tick()).toMatchObject({ lastTick: { state: 'observed', sequence: 1 }, lastError: null });
  });

  it('refuses a person whose credential does not custody their agent, reading the estate’s own chain at a verified head', async () => {
    const w = await world();
    await w.enrol();
    await w.tick();
    w.town.s.custodians.clear();
    expect(await w.issue()).toMatchObject({ status: 403 });
    w.town.s.custodians.add(eoa);
    w.town.s.down = true;                             // no verified head: unreadable is never "yes", and is asked again
    expect(await w.issue()).toMatchObject({ state: 'not_yet', reason: 'custody_not_final' });
    const calls = w.town.s.calls.filter((c) => c.method === 'eth_call');
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c.params[1]).toMatchObject({ requireCanonical: true });
  });

  it('reads the chain once and asks about accreditation once in one issuance request, and keeps neither for the next (spec 466 L5)', async () => {
    const w = await world();
    await w.enrol();
    await w.tick();
    const lines: { kind?: string; step?: string; status?: number; spans?: Record<string, number> }[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((text: unknown) => { try { lines.push(JSON.parse(String(text))); } catch { /* another line */ } });
    const commitments = () => w.town.s.calls.filter((c) => c.method === 'eth_call' &&
      decodeFunctionData({ abi: SIM_ABI, data: (c.params[0] as { data: Hex }).data }).functionName === 'getBytes32Property').length;
    try {
      const at = Math.floor(Date.now() / 1000);
      await w.issue(hex('9'), hex('e', 64) as Hex32);               // one credential is already in the inventory
      const reads0 = commitments(), asks0 = w.out.accreditation, replays0 = w.out.opens.filter((o) => o === 'read vault:credential.status:*').length;
      const opened = await w.post('/v1/estate-membership/open',
        { member, custody: { kind: 'eoa', address: eoa }, operation: hex('a', 64), observedAt: at, expiresAt: at + 300 }, tokens.caller);
      expect(await opened.json()).toMatchObject({ state: 'open' });
      // The final block and the tip are one block here, so the commitment is asked for once. One request, one reading.
      expect(commitments() - reads0).toBe(1);
      expect(w.out.accreditation - asks0).toBe(1);
      // A reservation reads no credential's history: the unique slot record is the claim (spec 466 L15).
      expect(w.out.opens.filter((o) => o === 'read vault:credential.status:*').length).toBe(replays0);
      // The next request reads the chain for itself: nothing was kept.
      const reads1 = commitments(), asks1 = w.out.accreditation;
      const again = await w.post('/v1/estate-membership/open',
        { member: hex('4'), custody: { kind: 'eoa', address: eoa }, operation: hex('b', 64), observedAt: at, expiresAt: at + 300 }, tokens.caller);
      expect(again.status).toBe(200);
      expect(commitments() - reads1).toBe(1);
      expect(w.out.accreditation - asks1).toBe(1);
      // The operator's line: the step, the status, numbers by fixed name, and nothing about the person.
      const line = lines.find((l) => l.kind === 'issuer_request')!;
      expect(line).toMatchObject({ step: 'open', status: 200, spans: { town_readings: 1, accreditation_asks: 1 } });
      expect(Object.keys(line.spans!).every((k) => /^[a-z_]+$/.test(k)) && Object.values(line.spans!).every((v) => typeof v === 'number')).toBe(true);
      expect(JSON.stringify(line)).not.toContain(member.slice(2));
    } finally { log.mockRestore(); }
  });

  it('an ordinary run proves the head once when no proof is kept, and not again (spec 466)', async () => {
    const w = await world();
    await w.enrol();
    await w.tick();
    expect(await w.issue()).toMatchObject({ state: 'delivered' });
    w.pass(3_600_000);
    await w.clock().alarm();                                       // the act keeps its own proof
    await w.tick();
    const proofs = () => (w.clockStore.get('proven-inventories') ?? []) as { head: string }[];
    const kept = proofs()[0];
    expect(kept).toBeDefined();
    w.clockStore.delete('proven-inventories');                     // lost, or never made: a deploy between two acts
    forgetInventories();
    const count = async () => { const n = w.out.opens.length; expect(await w.tick()).toMatchObject({ lastTick: { state: 'observed' } }); return w.out.opens.length - n; };
    const first = await count();
    expect(proofs()).toEqual([kept]);
    const second = await count();
    expect(second).toBeLessThan(first);                            // it reads no inventory when the proof is there
    expect(await w.issue(hex('5'), hex('e', 64) as Hex32)).toMatchObject({ state: 'delivered' });
  });

  it('makes the same number of vault trips per credential with 5 credentials and with 200, and says it in the operator’s line (spec 466 §2)', async () => {
    const w = await world();
    await w.enrol();
    await w.tick();
    const lines: { kind?: string; step?: string; spans?: Record<string, number> }[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((text: unknown) => { try { lines.push(JSON.parse(String(text))); } catch { /* another line */ } });
    const at = (i: number, n: number) => ('0x' + (i + 16).toString(16).padStart(n, 'd')) as Hex32;
    let issued = 0;
    const upTo = async (n: number) => {
      while (issued < n) { expect(await w.issue(at(issued, 40), at(issued, 64))).toMatchObject({ state: 'delivered' }); issued++; }
      w.pass(3_600_000);                                          // the act that takes them into the head
      await w.clock().alarm();
      await w.tick();
    };
    /** The trips of one issuance's two requests. `cold`: in an isolate that has proven no head yet. `lost`: and the
     *  clock has no proof of it either. */
    const trips = async (cold: boolean, lost = false) => {
      lines.length = 0;
      if (cold) forgetInventories();
      if (lost) w.clockStore.delete('proven-inventories');
      expect(await w.issue(at(issued, 40), at(issued, 64))).toMatchObject({ state: 'delivered' });
      issued++;
      const of = (step: string) => lines.find((l) => l.kind === 'issuer_request' && l.step === step)!.spans!;
      return { open: of('open').vault_trips, record: of('record').vault_trips, replays: of('record').inventory_replays ?? 0, shared: of('record').inventory_shared ?? 0 };
    };
    try {
      await upTo(5);
      const few = [await trips(true), await trips(true, true), await trips(false)];
      await upTo(200);
      const many = [await trips(true), await trips(true, true), await trips(false)];
      for (const [cold, lost, warm] of [few, many]) {
        expect(warm).toMatchObject({ record: 16, replays: 0 });
        expect(cold).toMatchObject({ record: 16, replays: 0, shared: 1 });   // the clock's proof of this head
        expect(lost).toMatchObject({ record: 18, replays: 1, shared: 0 });   // the inventory, and the intake again after it
        // Ten, and one more for each index that turned out to be taken.
        for (const { open } of [cold!, lost!, warm!]) { expect(open).toBeGreaterThanOrEqual(10); expect(open).toBeLessThanOrEqual(12); }
      }
    } finally { log.mockRestore(); }
  }, 60_000);

  it('asks the town about each row it issues once per tick, so the town keeps its decision current, and keeps no answer itself (spec 466 L16)', async () => {
    const w = await world();
    await w.enrol();
    const before = w.out.accreditation;
    expect(await w.tick()).toMatchObject({ lastTick: { state: 'observed' } });
    const perTick = w.out.accreditation - before;
    expect(perTick).toBeGreaterThanOrEqual(1);                    // one question per row this issuer issues
    expect(perTick).toBeLessThanOrEqual(2);
    // An issuance still asks the town itself: the clock's question answered nothing for it.
    const asked = w.out.accreditation;
    expect(await w.issue()).toMatchObject({ state: 'delivered' });
    expect(w.out.accreditation).toBeGreaterThan(asked);
  });

  it('keeps a bounded number of observation receipts: the clock removes those past their use, never the ones in use (spec 466 L17)', async () => {
    const w = await world();
    await w.enrol();
    const receipts = async () => (await w.store.vault.livePrefix(issuer, 'vault:credential.publication:0x')).length;
    // Twenty readings, two minutes apart. Each confirmed reading leaves one receipt.
    let most = 0;
    for (let i = 0; i < 20; i++) {
      expect(await w.tick()).toMatchObject({ lastTick: { state: 'observed' } });
      most = Math.max(most, await receipts());
      w.pass(120_000);
    }
    // Never more than the newest eight and those of the last fifteen minutes (eight ticks), plus the one just written.
    expect(most).toBeLessThanOrEqual(9);
    expect(await receipts()).toBeLessThanOrEqual(9);
    // A removed receipt is gone, row and all: not a tombstone.
    expect(w.out.opens.filter((o) => /^write vault:credential\.publication:0x[0-9a-f]{64}$/.test(o)).length).toBeGreaterThan(20);
    // Delivery still works under the reading the journal names.
    expect(await w.tick()).toMatchObject({ lastTick: { state: 'observed' } });
    expect(await w.issue()).toMatchObject({ state: 'delivered' });
  });

  it('says "not yet" apart from "refused": an agent not on the chain at a final head, and an issuer with no final head (spec 466 L6)', async () => {
    const w = await world();
    await w.enrol();
    await w.tick();
    const at = () => Math.floor(Date.now() / 1000);
    const ask = async (operation: Hex32) => (await w.post('/v1/estate-membership/open',
      { member, custody: { kind: 'eoa', address: eoa }, operation, observedAt: at(), expiresAt: at() + 300 }, tokens.caller));
    // The member's agent was deployed in a block that is not final: no code at the verified head, so the custody
    // read says no. That is "not yet", with a fixed word, and nothing is reserved or kept for it.
    w.town.s.custodians.clear();
    w.town.s.undeployed.add(member);
    const writes = () => w.out.opens.filter((o) => o.startsWith('write ')).length;
    const before = writes();
    const early = await ask(hex('a', 64) as Hex32);
    expect(early.status).toBe(200);
    expect(await early.json()).toEqual({ state: 'not_yet', reason: 'custody_not_final' });
    expect(writes()).toBe(before);
    // The agent is on the final chain, and the credential does not custody it at a head older than the runtime's
    // observation: the credential may have been added in a block this operator has not verified yet. Still "not yet".
    w.town.s.undeployed.clear();
    vi.setSystemTime(Date.now() + 2_000);                           // the runtime observes; no newer block is final here
    expect(await (await ask(hex('a', 64) as Hex32)).json()).toEqual({ state: 'not_yet', reason: 'custody_not_final' });
    expect(writes()).toBe(before);
    // A final head at or after the observation, and still no custody: a refusal, as before.
    const observed = at();
    w.town.advance(observed);
    expect((await w.post('/v1/estate-membership/open',
      { member, custody: { kind: 'eoa', address: eoa }, operation: hex('a', 64), observedAt: observed, expiresAt: observed + 300 }, tokens.caller)).status).toBe(403);
    // No verified head at all: nothing was learned about the person. Never accepted, never refused for it, and nothing
    // is kept or reserved: the same question is asked again (spec 466 L47).
    w.town.s.undeployed.add(member);
    w.town.s.down = true;
    const unread = writes();
    expect(await (await ask(hex('a', 64) as Hex32)).json()).toEqual({ state: 'not_yet', reason: 'custody_not_final' });
    expect(writes()).toBe(unread);
    w.town.s.down = false;
    // The block is final: the same proposal, made again, is opened.
    w.town.s.undeployed.clear();
    w.town.s.custodians.add(eoa);
    expect(await (await ask(hex('a', 64) as Hex32)).json()).toMatchObject({ state: 'open' });

    // The issuer's own act is in flight: there is no final head to reserve a slot under. Also "not yet".
    expect(await w.issue()).toMatchObject({ state: 'delivered' });
    w.pass(3_600_000);
    w.sender.settles = false;
    expect(await w.tick()).toMatchObject({ lastTick: { state: 'pending' } });
    w.town.s.custodians.add(hex('8'));
    const during = await w.post('/v1/estate-membership/open',
      { member: hex('4'), custody: { kind: 'eoa', address: hex('8') }, operation: hex('b', 64), observedAt: at(), expiresAt: at() + 300 }, tokens.caller);
    expect(await during.json()).toEqual({ state: 'not_yet', reason: 'head_not_final' });
  });

  it('issues both rows through the entrypoint once the mailbox verifier is pinned: the member row by custody, the email row by one receipt, spent once', async () => {
    const service = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', service.publicKey) as { kty: string; crv: string; x: string; y: string };
    const audience = 'urn:ap:estate-issuance:hope';
    const mailbox = { MAILBOX_RECEIPT_JWK: JSON.stringify({ kty, crv, x, y }), MAILBOX_RECEIPT_ESTATE: 'hope', MAILBOX_RECEIPT_ORIGIN: 'https://home.hope.example', MAILBOX_RECEIPT_AUDIENCE: audience };
    const receiptFor = async (agent: string, change: Partial<MailboxChallengeReceiptV1> = {}, key = service.privateKey) => {
      const checkedAt = Math.floor(Date.now() / 1000) - 2;
      const input = mailboxReceiptSigningInput({ type: 'MailboxChallengeReceiptV1', estate: 'hope', origin: 'https://home.hope.example', audience,
        addressCommitment: b64u(new Uint8Array(32).fill(9)), agent: 'eip155:41:' + agent, ruleId: 'mailbox-challenge-v1', checkedAt, exp: checkedAt + 300,
        jti: b64u(crypto.getRandomValues(new Uint8Array(16))), ...change });
      return input + '.' + b64u(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(input))));
    };
    const w = await world(mailbox);
    await w.enrol();
    await w.tick();
    const before = w.outside();
    // The member row is unchanged by the pin.
    expect(await w.issue()).toMatchObject({ status: 200, state: 'delivered' });
    // The email row: a receipt for this agent, checked inside its five minutes, under the pinned key.
    const receipt = await receiptFor(member);
    const email = await w.issueEmail(receipt);
    expect(email).toMatchObject({ status: 200, state: 'delivered' });
    expect(JSON.parse(Buffer.from(email.credential!.split('.')[1]!, 'base64url').toString())).toMatchObject({
      type: ['VerifiableCredential', 'urn:ap:EstateEmailVerified'], holder: 'eip155:41:' + member, credentialSubject: { mailboxVerified: true } });
    // Silent, like the member row: nothing left the estate for either issuance.
    expect(w.outside()).toEqual(before);
    // The same receipt opens nothing for another operation or another agent; a receipt under another key opens nothing.
    w.town.s.custodians.add(hex('8'));
    expect(await w.issueEmail(receipt, hex('4'), hex('d', 64) as Hex32)).toMatchObject({ status: 403 });
    expect(await w.issueEmail(await receiptFor(hex('4'), { audience: 'urn:ap:other' }), hex('4'), hex('d', 64) as Hex32)).toMatchObject({ status: 403 });
    const other = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    expect(await w.issueEmail(await receiptFor(hex('4'), {}, other.privateKey), hex('4'), hex('d', 64) as Hex32)).toMatchObject({ status: 403 });
    expect(await w.issueEmail(await receiptFor(hex('4')), hex('4'), hex('d', 64) as Hex32)).toMatchObject({ status: 200, state: 'delivered' });
    // The receipts were spent in the issuer vault's own ledger, through the vault's gate.
    expect(w.out.opens.some((o) => /^write vault:credential\./.test(o) && /receipt/.test(o))).toBe(true);
  });

  it('does not issue the email row without the four pins, and stops when they are half set or name another estate or Home', async () => {
    const bare = await world();
    await bare.enrol();
    await bare.tick();
    expect(await bare.issueEmail('aGVhZGVy.cGF5bG9hZA.c2ln')).toMatchObject({ status: 403 });
    expect(await bare.issue()).toMatchObject({ status: 200, state: 'delivered' });
    const jwk = JSON.stringify(bare.pins.publicKeyJwk);
    const full = { MAILBOX_RECEIPT_JWK: jwk, MAILBOX_RECEIPT_ESTATE: 'hope', MAILBOX_RECEIPT_ORIGIN: 'https://home.hope.example', MAILBOX_RECEIPT_AUDIENCE: 'urn:ap:estate-issuance:hope' };
    const { hostMailbox } = await import('../src/estate-issuer-worker.js');
    expect(hostMailbox({}, bare.pins)).toBeUndefined();
    expect(hostMailbox(full, bare.pins)).toMatchObject({ audience: 'urn:ap:estate-issuance:hope' });
    for (const bad of [{ ...full, MAILBOX_RECEIPT_AUDIENCE: undefined }, { ...full, MAILBOX_RECEIPT_ESTATE: 'other' }, { ...full, MAILBOX_RECEIPT_ORIGIN: 'https://other.example' }, { ...full, MAILBOX_RECEIPT_JWK: '{"kty":"EC"}' }])
      expect(() => hostMailbox(bad, bare.pins)).toThrow('issuer_host_not_configured');
    // A half-pinned host refuses the member row too: nothing runs on a broken installation.
    const half = await world({ MAILBOX_RECEIPT_JWK: jwk });
    expect((await half.post('/v1/estate-issuer/status', {}, tokens.operator)).status).toBe(403);
  });

  it('enrols and publishes through the runtime’s real sender: the host’s call is the one its allow-list admits, under the host’s own token', async () => {
    const senderToken = 's'.repeat(43);
    const asked: { token?: string }[] = [];
    let real: ReturnType<typeof createIssuerSender>;
    const w = await world({ ISSUER_SENDER_TOKEN: senderToken, ISSUER_SENDER: { send: async (input) => { asked.push(input); return real.send(input); } } });
    const built: string[] = [];
    real = createIssuerSender({
      pins: { issuer, chainId: 41, resolver: w.pins.resolver, predicate: w.pins.predicate, entryPoint: w.pins.entryPoint, townEpoch: 'ep_town', callerSha256: await sha256(senderToken) },
      chain: pinnedChainPort({ chainId: 41, epoch: 'ep_town', rpc: (m, p) => w.town.rpc(m, p), finality: w.town.finality }),
      caller: async (t) => senderCaller(t, await sha256(senderToken)),
      sign: async () => ('0x' + '11'.repeat(65)) as `0x${string}`,
      build: async (call) => ({ sender: issuer, nonce: w.town.s.nonce, userOpHash: hex('b', 64), async submit() {
        built.push(call.data);
        w.town.set(decodeFunctionData({ abi: SIM_ABI, data: call.data }).args[2] as `0x${string}`, Math.floor(Date.now() / 1000));
        return { blockNumber: BigInt(w.town.s.height), blockHash: w.town.hashOf(w.town.s.height), outcome: 'ran' as const };
      } }),
      settle: { tries: 1, waitMs: 1, sleep: async () => {} },
    });
    await w.enrol();
    expect(built).toHaveLength(1);
    expect(asked[0]!.token).toBe(senderToken);
    await w.tick();
    expect(await w.issue()).toMatchObject({ state: 'delivered' });
    w.pass(3_600_000);
    const inventoryReads = () => w.out.opens.filter((o) => o === 'read vault:credential.status:*').length;
    const replaysBefore = inventoryReads();
    await w.tick();
    // One publication replays the inventory a fixed number of times, whatever it holds (spec 466 L12). The act
    // itself, the set (once, kept for the length of the publication) and the read after signing: not once per
    // question the list builder asks.
    expect(inventoryReads() - replaysBefore).toBeLessThanOrEqual(8);
    expect(await w.tick()).toMatchObject({ lastTick: { state: 'observed', sequence: 2 }, lastError: null });
    expect(built).toHaveLength(2);
    // Without the host's token the sender refuses, and the host's enrolment stays pending with nothing sent.
    const bare = await world({ ISSUER_SENDER: { send: async (input) => real.send(input) } });
    expect(await bare.host().enrol(tokens.operator)).toEqual({ state: 'pending' });
    expect(built).toHaveLength(2);
  });

  // ── the list publisher ────────────────────────────────────────────────────────────────────────────────────────
  /** The estate station's publication process and the isolated key-service listener behind it, as far as the
   *  publisher meets them. The station is the real decision (estate-publication-broker.ts) over the same chain, its
   *  own ledger and its own evidence key. The key service applies the rules of the real one: a list is signed only
   *  for its own key and role and never with evidence; a revision only under the revision evidence rules (faithkms
   *  crates/akcs-auth/src/evidence.rs `check_revision_authority`). The vault Worker holds no key-service token. */
  async function publishing(arrangement: { direct?: boolean; setting?: string } = {}) {
    const TENANT = 'hope-issuer-v1', REVISION_KEY = '11111111-2222-4333-8444-555555555555', PUBLICATION_KEY = 'issuer-publication:hope-connect-1';
    const EVIDENCE = { issuer: 'https://revision-evidence.example', audience: 'key-service-revision' };
    const stationToken = 'b'.repeat(43);
    const keys = { jose: LocalEs256Signer.generate(), sdJwt: LocalEs256Signer.generate(), revision: LocalEs256Signer.generate(), evidence: LocalEs256Signer.generate(), stranger: LocalEs256Signer.generate() };
    const bare = (k: LocalEs256Signer) => { const { x, y } = k.publicJwk(); return { kty: 'EC' as const, crv: 'P-256' as const, x, y }; };
    const facet = (suite: 'es256-vc-jose' | 'es256-sd-jwt', key: LocalEs256Signer, akcsKeyId: string) => ({ suite, akcsKeyId, attestation: hex('9', 64),
      document: { facet: estateIssuerFacet({ homeOrigin: 'https://home.example', agent: issuer, estate: 'hope', suite, publicKeyJwk: bare(key), validFrom: '2026-12-01T00:00:00.000Z' }), facetHash: hex('8', 64), signature: '0x01' as const } });
    const record = { type: 'ap.estate-issuer.v1', statusMode: 'vault', agent: issuer, chainId: 41, attestationRegistry: hex('d'), facets: [facet('es256-vc-jose', keys.jose, 'akcs-jose'), facet('es256-sd-jwt', keys.sdJwt, 'akcs-sd')] } as unknown as EstateIssuerV1;
    const calls = { lists: 0, revisions: 0, asked: 0, refusedByKeyService: [] as string[] };
    const sha256hex = async (bytes: Uint8Array) => '0x' + Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
    const seams: ListPublisherSeams = {
      liveness: async (r) => r.facets.map((f) => ({ keyId: f.document.facet.keyId, facet: f.document.facet, live: true as const })) as never,
    };
    const listener = { wrongKey: false, revisionInputs: [] as string[] };
    async function keyService(request: PublicationSignRequest): Promise<Uint8Array> {
      const refuse = (why: string): never => { calls.refusedByKeyService.push(why); throw Error('key service: ' + why); };
      const { message } = request;
      if (request.purpose === 'ES256_STATUS_SHA256') {
        // Lists: each key through its own role's caller, and an evidence token is refused for this purpose.
        const key = request.keyId === 'akcs-jose' && request.role === 'bitstring' ? keys.jose : request.keyId === 'akcs-sd' && request.role === 'token' ? keys.sdJwt : refuse('list caller');
        if (request.evidence) refuse('evidence on a list');
        calls.lists++;
        return (listener.wrongKey ? keys.stranger : key).sign(message);
      }
      if (request.role !== 'publication' || request.keyId !== REVISION_KEY || !request.evidence) refuse('revision caller');
      const { audience, evidenceToken } = request.evidence!;
      const [h, c, sig] = evidenceToken.split('.') as [string, string, string];
      const claims = JSON.parse(Buffer.from(c, 'base64url').toString()) as Record<string, unknown>;
      const revision = JSON.parse(Buffer.from(Buffer.from(message).toString().split('.')[1]!, 'base64url').toString()) as { iss: string; sequence: number };
      const jwsHeader = JSON.parse(Buffer.from(Buffer.from(message).toString().split('.')[0]!, 'base64url').toString()) as { kid: string };
      const now = Math.floor(Date.now() / 1000);
      const evidenceKey = await crypto.subtle.importKey('jwk', bare(keys.evidence), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      if (!await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, evidenceKey, Buffer.from(sig, 'base64url'), new TextEncoder().encode(h + '.' + c))) refuse('evidence signature');
      if (Object.keys(claims).sort().join() !== 'aud,digest,exp,iat,iss,key_id,publication_key_id,signing_purpose,status_sequence,sub,tenant_id') refuse('unknown claim');
      if (audience !== jwsHeader.kid || claims.iss !== EVIDENCE.issuer || claims.aud !== EVIDENCE.audience || claims.sub !== revision.iss || claims.tenant_id !== TENANT ||
          claims.key_id !== request.keyId || claims.publication_key_id !== jwsHeader.kid || claims.status_sequence !== String(revision.sequence) ||
          claims.signing_purpose !== 'ES256_STATUS_REVISION_SHA256' || claims.digest !== await sha256hex(message) ||
          (claims.iat as number) > now || (claims.exp as number) <= now || (claims.exp as number) - (claims.iat as number) > 60) refuse('evidence claims');
      calls.revisions++;
      listener.revisionInputs.push(Buffer.from(message).toString());
      return keys.revision.sign(message);
    }
    const w = await world({
      ESTATE_ISSUER_RECORD: JSON.stringify(record), ISSUER_REVISION: JSON.stringify({ keyId: PUBLICATION_KEY, publicKeyJwk: bare(keys.revision) }),
      UNIVERSAL_SIGNATURE_VALIDATOR: hex('f'), ESTATE_PUBLICATION_TOKEN: stationToken,
      // The binding is the station's VPC service, or (the direct arrangement) the estate's signer Worker.
      ESTATE_PUBLICATION: { fetch: async (url, init) => arrangement.direct ? (direct.requests.push(String(init?.body)), asked(() => signer().service.fetch(url, init))) : station(url, init) },
      ...(arrangement.setting === undefined ? {} : { ESTATE_SIGNING: arrangement.setting }),
    }, seams);
    const brokerPins: RevisionBrokerPins = { estate: 'hope', issuer: caip, homeOrigin: w.pins.homeOrigin, lists: w.pins.facets, tenantId: TENANT, keyId: REVISION_KEY, publicationKeyId: PUBLICATION_KEY,
      evidence: EVIDENCE, chainId: 41, townEpoch: 'ep_town', resolver: w.pins.resolver, predicate: w.pins.predicate, maxPerHour: 6 };
    const ledger: { sequence: number; issuedAt: number; at: number }[] = [];
    const attempts: number[] = [];
    const chain = pinnedChainPort({ chainId: 41, epoch: 'ep_town', rpc: (m, p) => w.town.rpc(m, p), finality: w.town.finality });
    const ports: EstatePublicationPorts = {
      now: Date.now, signer: { alg: 'ES256', kid: p256JwkThumbprint(bare(keys.evidence)), sign: async (m) => keys.evidence.sign(m) },
      readCommitment: () => chain.readAtHead({ address: w.pins.resolver, abi: SIM_ABI, functionName: 'getBytes32Property', args: [issuer, w.pins.predicate] }),
      ledger: {
        advance(entry) {
          if (!ledgerAllows(ledger.at(-1) ?? null, ledger.filter((r) => r.at > entry.at - 3600).length, entry)) return false;
          ledger.push(entry);
          return true;
        },
        attempt(_kind, at, max) { if (attempts.filter((t) => t > at - 3600).length >= max) return false; attempts.push(at); return true; },
      },
      sign: keyService,
    };
    const stationKeys = { lists: [{ akcsKeyId: 'akcs-jose', publicKeyJwk: bare(keys.jose) }, { akcsKeyId: 'akcs-sd', publicKeyJwk: bare(keys.sdJwt) }], revision: { publicKeyJwk: bare(keys.revision) } } as const;
    const publishAtStation = createEstatePublication(brokerPins, stationKeys, ports);
    /** The revision's own check, chain read and ledger, as the publication runs it on the bytes it built. */
    const decide = createRevisionBroker(brokerPins, ports);
    const brokerState = { down: false, requests: [] as string[], answer: undefined as undefined | ((answer: { lists: Record<string, string>; revision: string }) => unknown) };
    async function station(url: string, init?: RequestInit): Promise<Response> {
      calls.asked++;
      brokerState.requests.push(String(init?.body));
      if (brokerState.down) return Response.json({ error: 'publication_unavailable' }, { status: 503 });
      if (!url.endsWith(ESTATE_PUBLICATION_PATH) || (init!.headers as Record<string, string>)['x-ap-authorization'] !== 'Bearer ' + stationToken) return Response.json({ error: 'publication_refused' }, { status: 403 });
      try { const answer = await publishAtStation(JSON.parse(String(init!.body))); return Response.json(brokerState.answer ? await brokerState.answer(answer) : answer); }
      catch (e) { return Response.json({ error: (e as Error).message }, { status: (e as Error).message === 'publication_unavailable' ? 503 : 403 }); }
    }
    // THE DIRECT ARRANGEMENT: the same publication checker inside the estate's signer Worker, over its own SQLite
    // ledger, its own chain read, the shared key service under its own callers, and the release signer's approval.
    const release = releaseFixture(() => Math.floor(Date.now() / 1000), [
      { estate: 'hope', issuance: { subject: issuer, issuerKeyId: w.pins.facets[0], credentialTypes: Object.values(ESTATE_CREDENTIAL_TYPES).map((r) => r.signedType) },
        revision: { tenantId: TENANT, keyId: REVISION_KEY, publicationKeyId: PUBLICATION_KEY, issuer: caip } },
      { estate: 'other', issuance: { subject: hex('9'), issuerKeyId: 'issuer-key:vc-jose:other-connect-1', credentialTypes: ['urn:ap:EstateMember'] },
        revision: { tenantId: 'other-issuer-v1', keyId: '11111111-2222-4333-8444-555555555556', publicationKeyId: 'issuer-publication:other-connect-1', issuer: 'eip155:41:' + hex('9') } },
    ], undefined, keys.evidence);
    const direct = { releaseIndex: 0, callers: [] as string[], requests: [] as string[], made: undefined as ReturnType<typeof directSigner> | undefined };
    function signer() {
      if (direct.made) return direct.made;
      const parsed = estateSignerConfig(JSON.stringify({ kms: { baseUrl: 'https://keys.example' },
        issue: issuePinsFixture({ estate: 'hope', chainId: 41, issuer, homeOrigin: w.pins.homeOrigin, keyId: w.pins.facets[0], akcsKeyId: 'akcs-jose', tenantId: TENANT, publicKeyJwk: bare(keys.jose) }),
        publication: { pins: { ...brokerPins, evidence: RELEASE_REVISION }, keys: stationKeys },
        callers: { issue: { tokenHash: 'a'.repeat(64), validFrom: 1, expiresAt: 2 }, publication: { tokenHash: 'b'.repeat(64), validFrom: 1, expiresAt: 2 } } }));
      return direct.made = directSigner({ issue: parsed.issue, publication: parsed.publication }, { issue: 'i'.repeat(43), publication: stationToken }, Date.now, {
        release: release.client(direct.releaseIndex), custodies: async () => false,
        readCommitment: ({ resolver, issuer: subject, predicate }) => chain.readAtHead({ address: resolver, abi: SIM_ABI, functionName: 'getBytes32Property', args: [subject, predicate] }),
        // The shared key service: `status` signs both lists' keys, `revision` the publication key, each in the estate's tenant.
        sign: async (ask) => {
          direct.callers.push(ask.caller);
          if (ask.tenantId !== TENANT || (ask.caller !== 'status' && ask.caller !== 'revision') || (ask.caller === 'revision') !== (ask.purpose === 'ES256_STATUS_REVISION_SHA256')) throw Error('not this caller');
          return keyService({ role: ask.caller === 'revision' ? 'publication' : ask.keyId === 'akcs-jose' ? 'bitstring' : 'token', keyId: ask.keyId, purpose: ask.purpose as never, message: ask.message, ...(ask.evidence ? { evidence: ask.evidence } : {}) });
        },
      });
    }
    async function asked(send: () => Promise<Response>): Promise<Response> {
      calls.asked++;
      if (brokerState.down) return Response.json({ error: 'publication_unavailable' }, { status: 503 });
      return send();
    }
    const served = (path: string) => (new w.made.IssuerPublicStatus({} as never, w.env) as unknown as { get(path: string): Promise<{ status: number; body: string; contentType: string; cacheSeconds?: number }> }).get(path);
    const revisionUrl = w.pins.homeOrigin + '/status/revision';
    const listPaths = ['/status/' + encodeURIComponent(w.pins.facets[0]) + '/revocation/0', '/status/' + encodeURIComponent(w.pins.facets[0]) + '/suspension/0', '/status/' + encodeURIComponent(w.pins.facets[1]) + '/token/0'];
    /** A stranger's check of the served set: the revision verifies under the pinned key and binds the three served lists. */
    async function strangerVerifies(sequence: number) {
      const set = (await w.clock().published())!;
      const [revision, ...lists] = await Promise.all([served('/status/revision'), ...listPaths.map(served)]);
      if (revision!.status !== 200 || lists.some((l) => l!.status !== 200)) return false;
      const url = (path: string) => w.pins.homeOrigin + '/status/' + path.slice('/status/'.length).split('/').map((part, i) => i === 0 ? encodeURIComponent(decodeURIComponent(part)) : part).join('/');
      return verifyStatusRevision(revision!.body, { issuer: caip, url: revisionUrl, sequence, issuedAt: set.validFrom / 1000, expiresAt: set.validUntil / 1000, keyId: PUBLICATION_KEY,
        publicKeyJwk: bare(keys.revision), nowSeconds: Math.floor(Date.now() / 1000),
        lists: { revocation: { url: url(listPaths[0]!), body: lists[0]!.body }, suspension: { url: url(listPaths[1]!), body: lists[1]!.body }, token: { url: url(listPaths[2]!), body: lists[2]!.body } } });
    }
    return { w, calls, served, listPaths, strangerVerifies, brokerState, brokerPins, ledger, decide, publishAtStation, listener, keys, attempts, release, direct, signer, station };
  }

  it('publishes the three lists and the revision from the clock with ONE request to the station, and serves the kept bytes', async () => {
    const { w, calls, served, listPaths, strangerVerifies, ledger } = await publishing();
    // Not enrolled: nothing is published and nothing is served.
    expect((await served('/status/revision')).status).toBe(503);
    await w.enrol();
    await w.tick();
    // Head 1, an empty inventory: one complete set, signed once.
    expect(calls).toMatchObject({ lists: 3, revisions: 1, asked: 1, refusedByKeyService: [] });
    expect(await w.clock().lists()).toMatchObject({ state: 'published', sequence: 1 });
    expect(await strangerVerifies(1)).toBe(true);
    const revision = await served('/status/revision');
    expect(revision).toMatchObject({ status: 200, contentType: 'application/ap-status-revision+jwt', cacheSeconds: 60 });
    expect(await served(listPaths[0]!)).toMatchObject({ status: 200, contentType: 'application/vc+jwt', cacheSeconds: 60 });
    expect(await served(listPaths[2]!)).toMatchObject({ status: 200, contentType: 'application/statuslist+jwt', cacheSeconds: 60 });
    expect((await served('/status/' + encodeURIComponent(w.pins.facets[0]) + '/token/0')).status).toBe(404);
    expect((await served('/status/' + encodeURIComponent(w.pins.facets[0]) + '/revocation/1')).status).toBe(404);

    // More ticks, an issuance, more ticks inside the period: nothing is signed and the served bytes do not change.
    await w.tick();
    expect(await w.issue()).toMatchObject({ state: 'delivered' });
    await w.tick();
    expect(calls).toMatchObject({ lists: 3, revisions: 1, asked: 1 });
    expect(await w.clock().lists()).toMatchObject({ state: 'current', sequence: 1 });
    expect((await served('/status/revision')).body).toBe(revision.body);

    // The period turns: the chain moves to head 2 and the set for head 2 replaces the kept one, in the same tick that
    // asks the observer.
    w.pass(3_600_000);
    const inventoryReads = () => w.out.opens.filter((o) => o === 'read vault:credential.status:*').length;
    const replaysBefore = inventoryReads();
    await w.tick();
    // One publication replays the inventory a fixed number of times, whatever it holds (spec 466 L12). The act
    // itself, the set (once, kept for the length of the publication) and the read after signing: not once per
    // question the list builder asks.
    expect(inventoryReads() - replaysBefore).toBeLessThanOrEqual(8);
    expect(await w.tick()).toMatchObject({ lastTick: { state: 'observed', sequence: 2 }, lastError: null });
    expect(calls).toMatchObject({ lists: 6, revisions: 2, asked: 2, refusedByKeyService: [] });
    expect(await strangerVerifies(2)).toBe(true);
    expect(ledger.map((r) => r.sequence)).toEqual([1, 2]);

    // A day later with nothing changed: the lists are renewed once, for the same sequence.
    w.pass(24 * 3_600_000);
    await w.tick();
    await w.tick();
    const head = (await w.clock().published())!.sequence;
    expect(calls.revisions).toBe(3);
    expect(ledger.at(-1)!.sequence).toBe(head);
    expect(await strangerVerifies(head)).toBe(true);
    // The operator reads what the publisher did.
    expect((await w.host().read(tokens.operator) as unknown as { lists: unknown }).lists).toMatchObject({ sequence: head });
  });

  it('keeps serving the last set while the station is away, never past its validity, and never signs a revision without evidence', async () => {
    const { w, calls, served, brokerState, strangerVerifies } = await publishing();
    await w.enrol();
    await w.tick();
    expect(await strangerVerifies(1)).toBe(true);
    brokerState.down = true;
    await w.issue();
    w.pass(3_600_000);
    await w.tick();
    await w.tick();
    // The chain is at head 2; the revision for it could not be signed. The set for head 1 is still the one served: a
    // reader that holds a revision to the chain refuses it by its sequence.
    expect(calls.revisions).toBe(1);
    expect(await w.clock().lists()).toMatchObject({ state: 'failed', error: 'estate_publication_unavailable' });
    expect((await w.clock().published())!.sequence).toBe(1);
    w.pass(48 * 3_600_000);
    expect((await served('/status/revision')).status).toBe(503);
    brokerState.down = false;
    // The first tick of the new period moves the chain; the lists follow once that head is final.
    await w.tick();
    await w.tick();
    expect((await served('/status/revision')).status).toBe(200);
  });

  it('refuses at the station: another estate, a head the chain does not carry, a sequence going back, a changed address', async () => {
    const { w, calls, brokerState, brokerPins, decide, publishAtStation, listener, attempts } = await publishing();
    await w.enrol();
    await w.tick();
    // What the vault sent: the head and three unsigned lists. No token of a key service, no revision bytes.
    const sent = JSON.parse(brokerState.requests.at(-1)!) as { estate: string; head: { sequence: number; count: number; inventoryDigest: string }; lists: Record<string, string> };
    expect(Object.keys(sent).sort()).toEqual(['estate', 'head', 'lists']);
    expect(Object.keys(sent.lists).sort()).toEqual(['revocation', 'suspension', 'token']);
    expect(Object.values(sent.lists).every((l) => l.split('.').length === 2)).toBe(true);
    // The whole request, refused before any signature is asked of the key service.
    const before = { ...calls };
    const refusedWhole = async (request: unknown) => expect(publishAtStation(request)).rejects.toThrow('publication_refused');
    const editList = (input: string, change: (payload: Record<string, unknown>) => void) => {
      const [h, c] = input.split('.') as [string, string];
      const payload = JSON.parse(Buffer.from(c, 'base64url').toString()) as Record<string, unknown>;
      change(payload);
      return h + '.' + b64u(JSON.stringify(payload));
    };
    await refusedWhole({ ...sent, estate: 'other' });
    await refusedWhole({ ...sent, extra: 1 });
    await refusedWhole({ ...sent, head: { ...sent.head, count: 1 } });                             // not the head the chain carries
    await refusedWhole({ ...sent, head: { ...sent.head, sequence: 2 } });
    await refusedWhole({ ...sent, lists: { ...sent.lists, revocation: sent.lists.suspension } });  // a list under another purpose
    await refusedWhole({ ...sent, lists: { ...sent.lists, token: editList(sent.lists.token!, (p) => { p.sub = 'https://elsewhere.example/status/x/token/0'; }) } });
    await refusedWhole({ ...sent, lists: { ...sent.lists, token: editList(sent.lists.token!, (p) => { p.exp = (p.iat as number) + 49 * 3600; }) } });
    await refusedWhole({ ...sent, lists: { ...sent.lists, revocation: editList(sent.lists.revocation!, (p) => { p.id = 'https://elsewhere.example/status/x/revocation/0'; }) } });
    expect(calls).toEqual(before);
    // A list the key service signed with another key is not used, and no revision is asked for.
    listener.wrongKey = true;
    await refusedWhole(sent);
    listener.wrongKey = false;
    expect(calls.revisions).toBe(before.revisions);
    // Its hour: `maxPerHour` requests reach the key service, then none.
    expect(attempts.length).toBe(2);
    const good = { estate: sent.estate, head: sent.head, signingInput: listener.revisionInputs.at(-1)! };
    // The broker's commitment is the vault's own.
    expect(revisionCommitment(brokerPins, good.head as never)).toBe(statusCommitmentCall({ chainId: 41, issuer, resolver: w.pins.resolver, predicate: w.pins.predicate }, good.head as never).commitment);
    expect(w.town.commitment()).toBe(revisionCommitment(brokerPins, good.head as never));
    const edit = (change: (claims: Record<string, unknown>, header: Record<string, unknown>) => void) => {
      const [h, c] = good.signingInput.split('.').map((part) => JSON.parse(Buffer.from(part, 'base64url').toString())) as [Record<string, unknown>, Record<string, unknown>];
      change(c, h);
      const jcs = (v: unknown): string => Array.isArray(v) ? '[' + v.map(jcs).join(',') + ']' : v && typeof v === 'object'
        ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + jcs((v as Record<string, unknown>)[k])).join(',') + '}' : JSON.stringify(v);
      return b64u(jcs(h)) + '.' + b64u(jcs(c));
    };
    const refused = async (request: unknown) => expect(decide(request)).rejects.toThrow('revision_refused');
    await refused({ ...good, estate: 'other' });
    await refused({ ...good, extra: 1 });
    await refused({ ...good, head: { ...good.head, sequence: 2 } });
    await refused({ ...good, head: { ...good.head, count: 1 } });                                // not the head the chain carries
    await refused({ ...good, signingInput: edit((c) => { c.sequence = 2; }) });                   // revision and head disagree
    await refused({ ...good, signingInput: edit((c) => { c.iss = 'eip155:41:' + hex('7'); }) });
    await refused({ ...good, signingInput: edit((c) => { c.sub = 'https://elsewhere.example/status/revision'; }) });
    await refused({ ...good, signingInput: edit((c) => { (c.lists as Record<string, { url: string }>).token!.url = 'https://elsewhere.example/status/x/token/0'; }) });
    await refused({ ...good, signingInput: edit((c) => { c.exp = (c.iat as number) + 49 * 3600; }) });
    await refused({ ...good, signingInput: edit((c) => { c.iat = (c.iat as number) + 3600; c.exp = (c.exp as number) + 3600; }) }); // dated ahead of the clock
    await refused({ ...good, signingInput: edit((_c, h) => { h.kid = 'issuer-publication:other-connect-1'; }) });
    await refused({ ...good, signingInput: edit((c) => { c.extra = true; }) });
    await refused({ ...good, signingInput: good.signingInput + '.x' });
    await refused({ ...good, signingInput: good.signingInput.replace('.', '.e30') });
    // The same revision again is allowed (a retry after a lost answer); an older issue time at this sequence is not.
    await expect(decide(good)).resolves.toMatchObject({ evidenceToken: expect.any(String) });
    await refused({ ...good, signingInput: edit((c) => { c.iat = (c.iat as number) - 60; c.exp = (c.exp as number) - 60; }) });
    // Eleven minutes on, the same bytes are a replay.
    w.pass(11 * 60_000);
    await refused(good);
    // The chain has moved to head 2: evidence for head 1 is no longer given.
    await w.issue();
    w.pass(3_600_000);
    await w.tick();
    await refused({ ...good, signingInput: edit((c) => { const d = Math.floor(Date.now() / 1000) - (c.iat as number); c.iat = (c.iat as number) + d; c.exp = (c.exp as number) + d; }) });
  });

  it('keeps nothing when a returned signature is not the pinned key’s over the bytes this Worker built', async () => {
    const { w, brokerState, keys, served, strangerVerifies } = await publishing();
    const sig = async (text: string) => b64u(await keys.stranger.sign(new TextEncoder().encode(text)));
    await w.enrol();
    // A station that answers with a revision signature from another key: the lists verify, the revision does not.
    brokerState.answer = async (answer) => ({ ...answer, revision: await sig('another revision') });
    await w.tick();
    expect(await w.clock().lists()).toMatchObject({ state: 'failed', error: 'publication_revision_refused' });
    expect(await w.clock().published()).toBeNull();
    expect((await served('/status/revision')).status).toBe(503);
    // One list signature from another key: that list is refused against its facet's anchored key.
    brokerState.answer = async (answer) => ({ ...answer, lists: { ...answer.lists, token: await sig('another list') } });
    await w.tick();
    expect(await w.clock().lists()).toMatchObject({ state: 'failed' });
    expect(await w.clock().published()).toBeNull();
    // The honest answer is kept.
    brokerState.answer = undefined;
    await w.tick();
    expect(await strangerVerifies(1)).toBe(true);
  });

  it('direct arrangement: the clock’s one request goes to the estate’s signer Worker, which asks the shared key service itself', async () => {
    const { w, calls, served, strangerVerifies, ledger, release, direct, signer } = await publishing({ direct: true, setting: 'direct' });
    await w.enrol();
    await w.tick();
    expect(calls).toMatchObject({ lists: 3, revisions: 1, asked: 1, refusedByKeyService: [] });
    expect(await w.clock().lists()).toMatchObject({ state: 'published', sequence: 1 });
    expect(await strangerVerifies(1)).toBe(true);
    // The station's ledger was never touched; the signer Worker's holds the revision. The approval was the release
    // signer's, asked once, and the key service was asked by the status caller three times and the revision caller once.
    expect(ledger).toEqual([]);
    expect(signer().db.prepare('SELECT sequence FROM revisions').all()).toEqual([{ sequence: 1 }]);
    expect(release.state.asked).toEqual([{ path: '/v1/release/revision', body: { sequence: 1, digest: expect.stringMatching(/^0x[0-9a-f]{64}$/) } }]);
    expect(direct.callers.sort()).toEqual(['revision', 'status', 'status', 'status']);
    // The period turns: head 2 is signed the same way; the sequence only goes up.
    await w.issue();
    w.pass(3_600_000);
    await w.tick();
    await w.tick();
    expect(await strangerVerifies(2)).toBe(true);
    expect(signer().db.prepare('SELECT sequence FROM revisions ORDER BY sequence').all()).toEqual([{ sequence: 1 }, { sequence: 2 }]);
    expect(calls).toMatchObject({ lists: 6, revisions: 2, asked: 2, refusedByKeyService: [] });
    expect((await served('/status/revision')).status).toBe(200);
  });

  it('direct arrangement: no revision is signed when the release signer is away or answers for another estate, and nothing is kept', async () => {
    const away = await publishing({ direct: true, setting: 'direct' });
    await away.w.enrol();
    away.release.state.down = true;
    await away.w.tick();
    // The checker signs the three lists first, as at the station; without an approval there is no revision, and a
    // set without its revision is never kept or served.
    expect(away.calls).toMatchObject({ lists: 3, revisions: 0, asked: 1 });
    expect(await away.w.clock().lists()).toMatchObject({ state: 'failed', error: 'estate_publication_unavailable' });
    expect(await away.w.clock().published()).toBeNull();
    // The signer holds ANOTHER estate's release token: the approval names that estate's tenant and key, and the key
    // service refuses it. No revision is signed.
    const other = await publishing({ direct: true, setting: 'direct' });
    other.direct.releaseIndex = 1;
    await other.w.enrol();
    await other.w.tick();
    expect(other.calls.revisions).toBe(0);
    expect(other.calls.refusedByKeyService).toEqual(['evidence claims']);
    expect(await other.w.clock().published()).toBeNull();
  });

  it('moved back to the station after the signer published higher sequences: the station continues at the chain’s head and never signs a lower one', async () => {
    // One estate, moved twice. What moves is the binding and the setting; the chain, the keys and the tokens stay.
    const arrangement: { direct?: boolean; setting?: string } = {};
    const { w, calls, strangerVerifies, ledger, brokerState, direct, signer, publishAtStation } = await publishing(arrangement);
    const move = (to: 'direct' | 'station') => { arrangement.direct = to === 'direct'; w.redeploy((env) => { if (to === 'direct') env.ESTATE_SIGNING = 'direct'; else delete env.ESTATE_SIGNING; }); };
    // A period in which one more member is issued to: the inventory changes, so the chain's head moves by one.
    let n = 0;
    const turn = async () => { n++; await w.issue(hex(String(3 + n)), hex(String(n), 64) as Hex32); w.pass(3_600_000); await w.tick(); await w.tick(); return (await w.clock().published())!.sequence; };
    const signerLedger = () => signer().db.prepare('SELECT sequence FROM revisions ORDER BY sequence').all().map((r) => (r as { sequence: number }).sequence);
    await w.enrol();
    await w.tick();
    expect(ledger.map((r) => r.sequence)).toEqual([1]);                       // on the station

    move('direct');
    expect(await turn()).toBe(2);
    expect(await turn()).toBe(3);
    expect(signerLedger()).toEqual([2, 3]);
    expect(ledger.map((r) => r.sequence)).toEqual([1]);                       // the station's ledger is two revisions behind

    // BACK. The station's ledger says 1; the chain says 3 and then 4. It signs for the chain's head or not at all.
    move('station');
    const revisionsBefore = calls.revisions;
    await w.tick();                                                           // inside the period: the kept set for 3 is current, nothing is asked
    expect(calls.revisions).toBe(revisionsBefore);
    expect(await turn()).toBe(4);
    expect(ledger.map((r) => r.sequence)).toEqual([1, 4]);
    expect(await strangerVerifies(4)).toBe(true);
    expect(signerLedger()).toEqual([2, 3]);

    // Every older request, replayed at the station that never saw 2 and 3: the station's own ledger would have let 2
    // and 3 pass (both are above its 1), and the chain read refuses each. No signature is asked of the key service.
    const before = { ...calls };
    for (const old of [brokerState.requests[0]!, ...direct.requests]) {
      expect((JSON.parse(old) as { head: { sequence: number } }).head.sequence).toBeLessThan(4);
      await expect(publishAtStation(JSON.parse(old))).rejects.toThrow('publication_refused');
    }
    expect(calls).toMatchObject({ lists: before.lists, revisions: before.revisions });
    expect(ledger.map((r) => r.sequence)).toEqual([1, 4]);

    // And forward again: the signer, whose ledger stopped at 3, continues at the chain's head; the same replays are refused there.
    move('direct');
    expect(await turn()).toBe(5);
    expect(signerLedger()).toEqual([2, 3, 5]);
    for (const old of [brokerState.requests[0]!, brokerState.requests.at(-1)!]) {
      const answer = await signer().service.fetch('https://estate-signer.internal/v1/estate-signer/publish', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ap-authorization': 'Bearer ' + 'b'.repeat(43) }, body: old });
      expect([answer.status, await answer.json()]).toEqual([403, { error: 'publication_refused' }]);
    }
    expect(signerLedger()).toEqual([2, 3, 5]);
    expect(await strangerVerifies(5)).toBe(true);
    // Across both ledgers no sequence was signed twice and none below one already signed after it.
    const order = [...ledger.map((r) => r.sequence), ...signerLedger()].sort((a, b) => a - b);
    expect(order).toEqual([1, 2, 3, 4, 5]);
  });

  it('an estate is on one arrangement: a setting that does not match its binding publishes nothing, and an unknown word stops', async () => {
    // The setting says the station; the binding is the signer Worker. The signer does not know the station's route.
    const mixed = await publishing({ direct: true });
    await mixed.w.enrol();
    await mixed.w.tick();
    expect(mixed.calls).toMatchObject({ lists: 0, revisions: 0, asked: 1 });
    expect(await mixed.w.clock().lists()).toMatchObject({ state: 'failed', error: 'estate_publication_refused' });
    expect(await mixed.w.clock().published()).toBeNull();
    // The setting says direct; the binding is still the station. The station does not know the signer's route.
    const stale = await publishing({ setting: 'direct' });
    await stale.w.enrol();
    await stale.w.tick();
    expect(stale.calls).toMatchObject({ lists: 0, revisions: 0, asked: 1 });
    expect(await stale.w.clock().lists()).toMatchObject({ state: 'failed', error: 'estate_publication_refused' });
    // Any other word is not a setting.
    const word = await publishing({ setting: 'station' });
    await word.w.enrol();
    await word.w.tick();
    expect(word.calls.asked).toBe(0);
    expect(await word.w.clock().lists()).toMatchObject({ state: 'failed', error: 'list_publisher_not_configured' });
  });

  it('stops with a fixed word when the publisher is half configured or names another issue', async () => {
    const half = await world({ ESTATE_PUBLICATION_TOKEN: 'b'.repeat(43) });
    await half.enrol();
    await half.tick();
    expect(await half.clock().lists()).toMatchObject({ state: 'failed', error: 'list_publisher_not_configured' });
    expect(await half.clock().published()).toBeNull();
    // With no publisher setting at all, nothing is attempted and nothing is said.
    const none = await world();
    await none.enrol();
    await none.tick();
    expect(await none.clock().lists()).toBeNull();
  });

  it('arms the clock from the Worker’s cron and on first use, and only for a configured issuer', async () => {
    const w = await world();
    expect(w.alarmAt()).toBeNull();
    await w.made.ensureClock(w.env);
    expect(w.alarmAt()).toBe(T0 + 120_000 - (T0 % 120_000));
    const bare = await world({ ESTATE_ISSUER_HOST: undefined });
    await bare.made.ensureClock(bare.env);
    expect(bare.alarmAt()).toBeNull();
    const first = await world();
    await first.post('/v1/estate-issuer/status', {}, tokens.operator);
    await Promise.all(first.waiting);
    expect(first.alarmAt()).not.toBeNull();
  });
});

describe.runIf(sqliteAvailable)('account-only Email Verified at the same entrypoint', () => {
  const path = '/v1/account-email/current', body = { member };
  it('does not exist until it is installed, and then answers the runtime’s token only', async () => {
    const off = await world();
    expect((await off.post(path, body, tokens.caller)).status).toBe(403);
    // Installed for ANOTHER issuer than this vault's: refused, never served.
    const { accountEmailWorld } = await import('../../agent-runtime/test/helpers/account-email-world.js'), { fakeAccountChain } = await import('../../agent-runtime/test/helpers/account-email-chain.js');
    const chain = fakeAccountChain(T0 / 1000), other = await accountEmailWorld(chain);
    const foreign = await world({ ACCOUNT_EMAIL: other.copies.vault });
    expect((await foreign.post(path, body, tokens.caller)).status).toBe(403);
    // Its own: this estate's name and Home.
    const own = await world({ ACCOUNT_EMAIL: other.copies.vault, ...other.mailboxEnv });
    own.pins.estate = 'pilot'; own.pins.homeOrigin = 'https://home.example';
    own.env.ESTATE_ISSUER_HOST = JSON.stringify(own.pins);
    const answer = await own.post(path, body, tokens.caller);
    expect([answer.status, await answer.json()]).toEqual([200, { answer: null }]);
    expect((await own.post(path, body, tokens.approver)).status).toBe(403);
    expect((await own.post(path, body, tokens.caller, { origin: 'https://home.example' })).status).toBe(403);
    expect((await own.post('/v1/account-email/anything', body, tokens.caller)).status).toBe(403);
    const resident = hex('6'), receipt = other.code(resident);
    const opened_ = await own.post('/v1/account-email/open', { member: resident, receipt }, tokens.caller);
    expect(opened_.status).toBe(200);
    expect(await opened_.json()).toMatchObject({ answer: { type: 'AccountEmailIssuanceV1', member: resident } });
    // The code is spent in the ledger the web-issued email uses, and the record is under its own prefix.
    const rows = own.store.sqlite.prepare('SELECT resource FROM vault_objects').all().map((r) => String((r as { resource: string }).resource));
    expect(rows.filter((r) => /:receipt:0x/.test(r) && !r.includes('account-email'))).toHaveLength(1);
    expect(rows.filter((r) => r.includes('account-email:'))).toHaveLength(2);
    expect((await own.post('/v1/account-email/open', { member, receipt: other.code(member) }, tokens.caller)).status).toBe(403);   // not listed
    await other.stop();
  });
});

describe.runIf(sqliteAvailable)('Spec 470 reserved AP1 membership at the issuer vault', () => {
  const operation = hex('8', 64), receipt = 'a'.repeat(12000);
  function proposal() {
    // The person spent 50 seconds inspecting the wallet challenge.
    const observedAt = Math.floor(Date.now() / 1000) - 50;
    return { type: 'reserved', member, operation, observedAt, expiresAt: observedAt + 300, receipt };
  }
  const path = '/v1/estate-membership/';
  afterEach(() => vi.restoreAllMocks());

  it('requires both explicit activation and the AP1 installation, keeping deployed issuance intact', async () => {
    const verifier = vi.spyOn(reservedEvidence, 'reservedVerifier');
    for (const [ap1, mode] of [[true, undefined], [true, 'v1'], [false, 'v2']] as const) {
      const w = await world({ RESERVED_ESTATE_MEMBER: mode }, {}, ap1);
      await w.enrol();
      await w.tick();
      expect((await w.post(path + 'open', proposal(), tokens.caller)).status).toBe(403);
      expect((await w.issue()).state).toBe('delivered');
    }
    expect(verifier).not.toHaveBeenCalled();
  });

  it('opens a private v2 reservation under the accredited definition and its own policy, without a transaction', async () => {
    // The controller verifier is the sole stand-in for the independent ERC-6492 read here.
    // Exercise the real AP1 row, encrypted storage, accreditation path, status slots and publication checks.
    let undeployed = true;
    const checked = vi.fn(async (o: Parameters<ReturnType<typeof reservedEvidence.reservedVerifier>>[0]) =>
      undeployed && o.member === member && o.estate === 'ap1-estate' && o.chainId === 3432073 && o.operation === operation &&
      JSON.stringify(o.evidence) === JSON.stringify({ kind: 'reserved-session', receipt }));
    vi.spyOn(reservedEvidence, 'reservedVerifier').mockReturnValue(checked);
    const w = await world({ RESERVED_ESTATE_MEMBER: 'v2' }, {}, true);
    await w.enrol();
    await w.tick();
    const before = w.outside();
    const open = (body: object) => w.post(path + 'open', body, tokens.caller);
    const proposed = proposal();
    for (const wrong of [
      { receipt: 'a.b.c' }, { receipt: receipt + 'x' }, { receipt: 'different' }, { receipt: '' },
      { custody: { kind: 'eoa', address: eoa } }, { operation: hex('6', 64) }, { member: hex('f') },
      { expiresAt: proposed.expiresAt - 1 }, { observedAt: proposed.observedAt - 300, expiresAt: proposed.observedAt },
    ]) expect((await open({ ...proposed, ...wrong })).status).toBe(403);
    expect(w.out.opens.filter(x => x.startsWith('write ') && x.includes(':delivery:'))).toEqual([]);
    const result = await open(proposed);
    expect(result.status).toBe(200);
    const { connection, slots } = await result.json() as {
      connection: { member: string; operation: string; observedAt: number };
      slots: { list: string; index: number }[];
    };
    expect(slots).toHaveLength(2);
    expect(checked).toHaveBeenCalledWith(expect.objectContaining({ observedAt: proposed.observedAt, operation, member }));
    const reserved = estateCredentialType('reserved'), deployed = ESTATE_CREDENTIAL_TYPES.member;
    const v2 = reserved.profile(w.settings.homeOrigin), v1 = deployed.profile(w.settings.homeOrigin);
    expect(v2.pins.definitionDigest).toBe(v1.pins.definitionDigest);
    expect(v2.pins.policyDigest).not.toBe(v1.pins.policyDigest);
    const doc = estateCredential(reserved, w.settings, connection, slots);
    expect(await w.host().kept(operation, tokens.approver)).toMatchObject({
      type: 'reserved', evidence: { kind: 'reserved-session', receipt },
      badge: { credential: doc, policy: v2.policy, reservation: { policyDigest: v2.pins.policyDigest, slots } },
    });
    const credential = await w.sign(doc);
    const record = (credential: string) => w.post(path + 'record', { operation, credential }, tokens.caller);
    expect((await record(await w.sign(estateCredential(deployed, w.settings, connection, slots)))).status).toBe(403);
    undeployed = false;
    expect((await record(credential)).status).toBe(403);
    undeployed = true;
    expect(await (await record(credential)).json()).toEqual({ state: 'delivered', operation, credential });
    expect(await (await open(proposed)).json()).toEqual({ state: 'delivered', operation, credential });
    // Neither malformed retry evidence nor a transition to a deployed account can retrieve a prior delivery.
    expect((await open({ ...proposed, receipt: 'invalid' })).status).toBe(403);
    undeployed = false;
    expect((await open(proposed)).status).toBe(403);
    expect((await w.post(path + 'advance', { operation }, tokens.caller)).status).toBe(403);
    expect(w.outside()).toEqual(before);
    expect(w.out.opens.some(r => r.includes(member) || r.includes(receipt))).toBe(false);
    expect(JSON.stringify(doc)).not.toContain(receipt);
    // Distinct pointers let a fresh deployed v1 operation proceed separately.
    expect(await w.issue()).toMatchObject({ state: 'delivered', operation: hex('a', 64) });
    // A stale or corrupted pointer referencing a deployed credential must not return that v1 credential.
    undeployed = true;
    const pointer = w.out.opens.find(r => r.startsWith('write ') && r.includes(':delivery:reserved:'))!.slice(6);
    const row = await w.store.vault.readStored(w.pins.issuer, pointer);
    await w.store.vault.writeGuarded(w.pins.issuer, pointer, { operation: hex('a', 64) }, { expectRev: row!.rev });
    expect((await open(proposed)).status).toBe(403);
  });
});
