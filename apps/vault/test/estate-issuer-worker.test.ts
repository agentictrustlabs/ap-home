// THE ESTATE ISSUER THROUGH ITS WORKER ENTRYPOINT AND ITS CLOCK, over fakes for everything outside the Worker: two
// chains with their finality services, the observer, the town's accreditation walk and the issuer agent's sender. The
// vault is the real encrypted store on node:sqlite. Nothing here calls a network or a key service.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { credentialDigestOf as digest, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { decodeFunctionData } from 'viem';
import { estateIssuerWorker, type EstateIssuerEnv } from '../src/estate-issuer-worker.js';
import { estateIssuerPins, type EstateIssuerPins } from '../src/estate-issuer-composition.js';
import { ESTATE_CREDENTIAL_TYPES } from '../../agent-runtime/src/estate-credential-types.js';
import { estateCredential } from '../../agent-runtime/src/estate-membership-issuer.js';
import { mailboxReceiptSigningInput, type MailboxChallengeReceiptV1 } from '@ap-home/shared/mailbox-receipt';
import { pinnedChainPort } from '@ap-home/shared/verified-chain';
import { createIssuerSender, senderCaller } from '../../agent-runtime/src/issuer-sender.js';
import { chainSim, rpcResponse, SIM_ABI } from './support/chain-sim.js';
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

async function world(change: Partial<EstateIssuerEnv> = {}) {
  const store = sqliteVault();
  opened.push(store);
  const town = chainSim(41, 'ep_town', T0 / 1000 - 5), commons = chainSim(42, 'ep_commons', T0 / 1000 - 5);
  town.s.custodians.add(eoa);
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', keys.publicKey) as { kty: 'EC'; crv: 'P-256'; x: string; y: string };
  const pins: EstateIssuerPins = {
    estate: 'hope', estateName: 'Hope', homeOrigin: 'https://home.hope.example', chainId: 41, issuer, keyId: 'issuer-key:vc-jose:hope-connect-1', akcsKeyId: 'k',
    facets: ['issuer-key:vc-jose:hope-connect-1', 'issuer-key:sd-jwt:hope-connect-1'], publicKeyJwk: { kty, crv, x, y },
    resolver: hex('2'), predicate: hex('1', 64) as Hex32, entryPoint: hex('e'), observerId, townEpoch: 'ep_town', commonsEpoch: 'ep_commons',
    callerSha256: await sha256(tokens.caller), approverSha256: await sha256(tokens.approver), operatorSha256: await sha256(tokens.operator),
    accreditation: { uid: hex('5', 64) as Hex32, chainId: 41 }, rootDigest: hex('6', 64) as Hex32,
  };
  // What leaves the Worker, by destination. The silent-issuance gate compares these before and after an issuance.
  const out = { observer: [] as { path: string; body: string }[], sent: [] as string[], accreditation: 0, opens: [] as string[] };
  const reading = { at: 0, readback: null as null | Record<string, unknown>, skewMs: 0, silent: false };
  const observer = (path: string, body: string) => {
    out.observer.push({ path, body });
    const q = JSON.parse(body) as { issuer: string; sequence: number; commitment: string };
    if (reading.silent || Object.keys(q).join() !== 'issuer,sequence,commitment' || q.commitment !== town.commitment()) return new Response(null, { status: 404 });
    const now = Date.now(), sec = Math.floor(now / 1000);
    if (path === '/v1/observe') {
      // One reading is kept for 180 s; asking earlier returns the same one.
      if (!reading.readback || reading.readback.sequence !== q.sequence || now - reading.at >= 180_000) {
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
  const ctxDo = { storage: { get: async (k: string) => storage.get(k), put: async (k: string, v: unknown) => { storage.set(k, structuredClone(v)); },
    getAlarm: async () => alarm, setAlarm: async (at: number) => { alarm = at; } } };
  const made = estateIssuerWorker<EstateIssuerEnv>(async (_env, owner, resource, op) => {
    if (owner !== issuer) throw Error('issuer_vault_key_unauthorized');
    out.opens.push(op + ' ' + resource);
    return store.vault;
  });
  const env: EstateIssuerEnv = {
    ESTATE_ISSUER_HOST: JSON.stringify(pins), RPC_URL: 'https://town-rpc.example', COMMONS_RPC_URL: 'https://commons-rpc.example',
    TOWN_FINALITY: town.finality, COMMONS_FINALITY_URL: undefined, COMMONS_FINALITY: commons.finality, ISSUER_OBSERVER_URL: 'https://observer.example',
    MEMBERSHIP_ACCREDITATION: { resolve: async (q) => { out.accreditation++; return q.rootDigest === pins.rootDigest ? { decision: 'accredited', root: { digest: pins.rootDigest } } : null; } },
    ISSUER_SENDER: { send: async (input) => {
      const call = decodeFunctionData({ abi: SIM_ABI, data: input.data as `0x${string}` });
      if (input.sender !== issuer || input.to !== pins.resolver || call.functionName !== 'setBytes32Property' || BigInt(input.nonce) !== town.s.nonce) throw Error('refused');
      out.sent.push(call.args[2] as string);
      town.set(call.args[2] as `0x${string}`, Math.floor(Date.now() / 1000));
    } },
    ...change,
  };
  // The Durable Object namespace: one object per issuer, the same instance for every stub.
  type Clock = { alarm(): Promise<void>; ensure(): Promise<number>; read(): Promise<Record<string, unknown>>; verdict(d: Hex32): Promise<unknown> };
  let clock: Clock;
  env.ISSUER_CLOCK = { idFromName: (name: string) => name, get: () => clock } as never;
  clock = new made.IssuerPublicationClock(ctxDo as never, env) as unknown as Clock;
  const waiting: Promise<unknown>[] = [];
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
  const settings = { estate: pins.estate, estateName: pins.estateName, homeOrigin: pins.homeOrigin, chainId: 41, issuer, keyId: pins.keyId, akcsKeyId: 'k' };
  /** The runtime's part: open, sign the credential the records require, hand it back. */
  async function issue(to: string = member, operation: Hex32 = hex('a', 64) as Hex32) {
    const at = Math.floor(Date.now() / 1000);
    const openedReply = await post('/v1/estate-membership/open', { member: to, custody: { kind: 'eoa', address: eoa }, operation, observedAt: at, expiresAt: at + 300 }, tokens.caller);
    if (openedReply.status !== 200) return { status: openedReply.status, state: 'refused' };
    const reply = await openedReply.json() as { state: string; connection: { member: string; operation: string; observedAt: number }; slots: { list: string; index: number }[] };
    if (reply.state !== 'open') return { status: 200, ...reply };
    const credential = await sign(estateCredential(ESTATE_CREDENTIAL_TYPES.member, settings, reply.connection, reply.slots));
    const recorded = await post('/v1/estate-membership/record', { operation: reply.connection.operation, credential }, tokens.caller);
    return { status: recorded.status, ...(await recorded.json() as { state: string; credential?: string }), operation: reply.connection.operation };
  }
  const enrol = async () => {
    expect(await (await post('/v1/estate-issuer/enrol', {}, tokens.operator)).json()).toEqual({ state: 'pending' });
    pass(5_000);
    expect(await (await post('/v1/estate-issuer/enrol', {}, tokens.operator)).json()).toEqual({ state: 'enrolled', sequence: 1 });
  };
  /** The email row, as the runtime relays it: the challenge service's receipt opens it, the same key signs. */
  async function issueEmail(receipt: string, to: string = member, operation: Hex32 = hex('c', 64) as Hex32) {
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
  return { store, town, commons, pins, out, reading, env, made, clock: () => clock, host, post, pass, tick, issue, issueEmail, enrol, outside, waiting, alarmAt: () => alarm };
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
  });

  it('the clock enrols by itself only while the operator’s switch is open', async () => {
    const closed = await world();
    await closed.tick();
    expect(closed.out.sent).toEqual([]);
    const w = await world({ ISSUER_ENROLMENT: 'open' });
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
    expect(await w.tick()).toMatchObject({ lastTick: { state: 'pending' } });           // sent; final at the next verified head
    expect(w.out.sent).toHaveLength(before.sent + 1);
    expect(await w.tick()).toMatchObject({ lastTick: { state: 'observed', sequence: 2 }, lastPublication: { sequence: 2 }, lastError: null });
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

  it('says a witness dated after its own clock by its own word, and keeps the earlier confirmation until a new one holds', async () => {
    const w = await world();
    await w.enrol();
    await w.tick();
    const kept = await w.clock().read();
    w.pass(60_000);                                   // the reading is now 180 s old: the observer reads again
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
    w.town.s.down = true;                             // no verified head: unreadable is "no"
    expect(await w.issue()).toMatchObject({ status: 403 });
    const calls = w.town.s.calls.filter((c) => c.method === 'eth_call');
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c.params[1]).toMatchObject({ requireCanonical: true });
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
    await w.tick();
    expect(await w.tick()).toMatchObject({ lastTick: { state: 'observed', sequence: 2 }, lastError: null });
    expect(built).toHaveLength(2);
    // Without the host's token the sender refuses, and the host's enrolment stays pending with nothing sent.
    const bare = await world({ ISSUER_SENDER: { send: async (input) => real.send(input) } });
    expect(await bare.host().enrol(tokens.operator)).toEqual({ state: 'pending' });
    expect(built).toHaveLength(2);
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
