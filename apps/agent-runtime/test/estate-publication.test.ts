// THE ESTATE STATION'S PUBLICATION HALF: its pins, its keys, its ledger over SQLite, its configuration, the accreditor
// route and the vault Worker's client. The whole decision is exercised end to end, with a real publication built by
// the vault Worker and a key service that applies the real evidence rules, in apps/vault/test/estate-issuer-worker.test.ts.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { ACCREDITOR_LIST_PATH, ESTATE_PUBLICATION_PATH, accreditorListsConfig, checkListInputs, checkRevisionRequest, createAccreditorLists, estatePublicationClient,
  estatePublicationKeys, ledgerAllows, revisionBrokerPins, type RevisionBrokerPins } from '../src/evidence/estate-publication-broker.js';
import { estatePublicationConfig, estatePublicationPort, publicationCallers, publicationLedger } from '../src/evidence/estate-publication-server.js';
import { emailWorkload, estateCaller, estateExchange, estatePublicationCaller, estatePublicationExchange, estateSecondCaller, estateTenant, pilotExchange, publicationRoles } from '../src/evidence/email-workload.js';
import { estateAuthorityPort, publicationStations } from '../src/issuer-publication-stations.js';

const hex = (c: string, n = 40) => ('0x' + c.repeat(n)) as `0x${string}`;
const pins: RevisionBrokerPins = { estate: 'hope', issuer: 'eip155:41:' + hex('1'), homeOrigin: 'https://home.hope.example',
  lists: ['issuer-key:vc-jose:hope-connect-1', 'issuer-key:sd-jwt:hope-connect-1'], tenantId: 'hope-issuer-v1', keyId: '11111111-2222-4333-8444-555555555555',
  publicationKeyId: 'issuer-publication:hope-connect-1', evidence: { issuer: 'https://revision-evidence.example', audience: 'key-service-revision' },
  chainId: 41, townEpoch: 'ep_town', resolver: hex('2'), predicate: hex('5', 64), maxPerHour: 6 };
const jwk = (c: string) => ({ kty: 'EC' as const, crv: 'P-256' as const, x: c.repeat(43), y: 'y'.repeat(43) });
const keys = { lists: [{ akcsKeyId: 'list-jose', publicKeyJwk: jwk('a') }, { akcsKeyId: 'list-sd', publicKeyJwk: jwk('b') }], revision: { publicKeyJwk: jwk('c') } } as const;

describe('the estate station’s publication half', () => {
  it('parses its pins strictly', () => {
    expect(revisionBrokerPins(structuredClone(pins))).toEqual(pins);
    for (const bad of [{ issuer: 'eip155:42:' + hex('1') }, { issuer: 'eip155:41:' + hex('1').toUpperCase() }, { homeOrigin: 'http://home.hope.example' }, { homeOrigin: 'https://home.hope.example/' },
      { lists: [pins.lists[0], pins.lists[0]] }, { keyId: 'k' }, { publicationKeyId: 'issuer-key:x' }, { maxPerHour: 0 }, { maxPerHour: 61 }, { predicate: hex('0', 64) },
      { evidence: { issuer: 'http://x', audience: 'a' } }, { evidence: { issuer: 'https://x', audience: 'a', extra: 1 } }, { extra: 1 }])
      expect(() => revisionBrokerPins({ ...pins, ...bad }), JSON.stringify(bad)).toThrow('revision_broker_not_configured');
  });

  it('refuses a request that is not exactly a revision before reading anything', () => {
    for (const bad of [null, {}, { estate: 'hope', signingInput: 'a.b', head: {} }, { estate: 'hope', signingInput: 'x'.repeat(9000) + '.b', head: { type: 'CredentialStatusHeadV1', issuer: pins.issuer, sequence: 1, count: 0, inventoryDigest: hex('4', 64) } },
      { estate: 'hope', signingInput: 'e30.e30', head: { type: 'CredentialStatusHeadV1', issuer: pins.issuer, sequence: 1, count: 0, inventoryDigest: hex('4', 64) } }])
      expect(() => checkRevisionRequest(pins, bad, 1_800_000_000)).toThrow('revision_refused');
  });

  it('keeps a ledger in which the sequence never goes down and each kind of request has an hourly ceiling', () => {
    const db = new DatabaseSync(':memory:');
    const hope = publicationLedger(db, 'hope', true), other = publicationLedger(db, 'other');
    const entry = (sequence: number, issuedAt: number, at: number) => ({ sequence, issuedAt, digest: '0x' + 'a'.repeat(64), at, maxPerHour: 3 });
    expect(hope.advance(entry(1, 100, 1000))).toBe(true);
    expect(hope.advance(entry(1, 100, 1001))).toBe(true);   // the same revision again
    expect(hope.advance(entry(1, 99, 1002))).toBe(false);   // an older issue time at this sequence
    expect(hope.advance(entry(3, 50, 1003))).toBe(true);    // a later sequence
    expect(hope.advance(entry(2, 500, 1004))).toBe(false);  // the sequence goes down: refused, whatever its date
    expect(hope.advance(entry(4, 600, 1005))).toBe(false);  // three in the hour
    expect(hope.advance(entry(4, 600, 1000 + 3601))).toBe(true);
    // Another estate's rows are its own.
    expect(other.advance(entry(1, 1, 1000))).toBe(true);
    expect(ledgerAllows(null, 0, { sequence: 1, issuedAt: 1, maxPerHour: 1 })).toBe(true);
    // Requests asked of the key service: counted by kind, before they are asked.
    expect([1, 2, 3].map((n) => hope.attempt('publication', 5000 + n, 2))).toEqual([true, true, false]);
    expect(hope.attempt('accreditor:eip155:41:' + hex('a'), 5004, 2)).toBe(true);
    expect(other.attempt('publication', 5004, 2)).toBe(true);
    expect(hope.attempt('publication', 5001 + 3601, 2)).toBe(true);
    db.close();
  });

  it('pins three distinct status keys', () => {
    expect(estatePublicationKeys(structuredClone(keys), pins)).toEqual(keys);
    for (const bad of [{ lists: [keys.lists[0], keys.lists[0]] }, { lists: [keys.lists[0], { ...keys.lists[1], akcsKeyId: pins.keyId }] }, { revision: { publicKeyJwk: jwk('a') } },
      { revision: { publicKeyJwk: { ...jwk('c'), d: 'private' } } }, { lists: [keys.lists[0]] }, { extra: 1 }])
      expect(() => estatePublicationKeys({ ...keys, ...bad }, pins), JSON.stringify(bad)).toThrow('revision_broker_not_configured');
  });

  it('checks each list input against the pins before anything is signed', () => {
    const now = 1_800_000_000;
    const b = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const url = (key: string, purpose: string) => pins.homeOrigin + '/status/' + encodeURIComponent(key) + '/' + purpose + '/0';
    const vc = (purpose: string, change: Record<string, unknown> = {}, header: Record<string, unknown> = {}) =>
      b({ alg: 'ES256', typ: 'vc+jwt', kid: 'did:web:home.hope.example:a:' + hex('1') + '#' + pins.lists[0], ...header }) + '.' + b({ id: url(pins.lists[0], purpose), credentialSubject: { statusPurpose: purpose }, ...change });
    const token = (change: Record<string, unknown> = {}, header: Record<string, unknown> = {}) =>
      b({ alg: 'ES256', typ: 'statuslist+jwt', kid: pins.lists[1], ...header }) + '.' + b({ sub: url(pins.lists[1], 'token'), iat: now - 5, exp: now - 5 + 48 * 3600, ...change });
    const good = { revocation: vc('revocation'), suspension: vc('suspension'), token: token() };
    expect(checkListInputs(pins, good, now)).toEqual({ issuedAt: now - 5, expiresAt: now - 5 + 48 * 3600 });
    for (const bad of [{ revocation: vc('suspension') }, { revocation: vc('revocation', { id: 'https://elsewhere.example/status/x/revocation/0' }) },
      { suspension: vc('suspension', {}, { kid: 'did:web:x#issuer-key:vc-jose:other-connect-1' }) }, { suspension: vc('suspension', {}, { alg: 'none' }) },
      { token: token({ iat: now + 60 }) }, { token: token({ iat: now - 601 }) }, { token: token({ exp: now - 5 + 49 * 3600 }) }, { token: token({ sub: url(pins.lists[0], 'token') }) },
      { token: token({}, { kid: pins.lists[0] }) }, { token: good.token + '.sig' }, { token: 'x'.repeat(262_145) + '.e30' }, { extra: 'a.b' }, { token: undefined }])
      expect(() => checkListInputs(pins, { ...good, ...bad }, now), JSON.stringify(bad).slice(0, 80)).toThrow('publication_refused');
  });

  it('accepts a configuration only for the estate’s own tenant, with two authorities and configured accreditors', () => {
    const managed = { keyUrl: 'https://opvault.vault.azure.net/keys/revision/' + 'a'.repeat(32), publicKeyJwk: jwk('m'), clientId: '11111111-2222-4333-8444-555555555555' };
    const workload = { mode: 'pilot', issuer: 'https://ap1-email-workloads.faithnet.internal', audience: 'ap1-email-workloads', kid: 'akcs-pilot-1', publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'w'.repeat(43) } };
    const base = { baseUrl: 'https://email-kms.agenticprimitives.net', pins, keys, managed, workload, chain: { finalityUrl: 'https://finality.example' } };
    const parse = (change: Record<string, unknown> = {}) => estatePublicationConfig(JSON.stringify({ ...base, ...change }));
    expect(parse()).toMatchObject({ pins, keys });
    expect(parse().accreditors).toBeUndefined();
    expect(estateTenant('hope')('publication')).toBe(pins.tenantId);
    const entry = (c: string, role = 'bitstring') => ({ account: 'eip155:41:' + hex(c), keyId: 'accreditor-list-' + c, role });
    // The accreditors' tenant defaults from the estate; a file may name another.
    expect(parse({ accreditors: { maxPerHour: 4, entries: [entry('a'), entry('b'), entry('c')] } }).accreditors).toEqual({ tenant: 'hope-accreditors-v1', maxPerHour: 4, entries: [entry('a'), entry('b'), entry('c')] });
    expect(parse({ accreditors: { tenant: 'ap1-accreditors-v1', maxPerHour: 4, entries: [entry('a', 'root-status'), entry('b', 'town-status')] } }).accreditors).toMatchObject({ tenant: 'ap1-accreditors-v1', entries: [{ role: 'root-status' }, { role: 'town-status' }] });
    for (const bad of [{ pins: { ...pins, tenantId: 'hope' } }, { baseUrl: 'https://kms.faithnet.io' }, { chain: { finalityUrl: 'http://finality.example' } }, { keys: { ...keys, lists: [keys.lists[0], keys.lists[0]] } },
      { extra: 1 }, { accreditors: { maxPerHour: 4, entries: [] } }, { accreditors: { maxPerHour: 4, entries: [entry('a'), entry('a')] } }, { accreditors: { maxPerHour: 4, entries: [entry('a', 'Bad Role')] } },
      { accreditors: { tenant: pins.tenantId, maxPerHour: 4, entries: [entry('a')] } }, { accreditors: { maxPerHour: 4, entries: [{ ...entry('a'), keyId: 'list-jose' }] } },
      { accreditors: { maxPerHour: 0, entries: [entry('a')] } }, { accreditors: { maxPerHour: 4, entries: [{ ...entry('a'), tenant: 'x' }] } }])
      expect(() => parse(bad), JSON.stringify(bad).slice(0, 90)).toThrow('revision_broker_not_configured');
    // Callers: by role, by hash, no hash twice.
    const caller = (role: string, c: string) => ({ role, tokenHash: c.repeat(64), validFrom: 1, expiresAt: 2 });
    expect(publicationCallers(JSON.stringify([caller('publication', 'a'), caller('accreditor', 'b')]))).toHaveLength(2);
    expect(() => publicationCallers(JSON.stringify([caller('publication', 'a'), caller('accreditor', 'a')]))).toThrow();
    expect(() => publicationCallers(JSON.stringify([caller('issue', 'a')]))).toThrow();
    // Its port is nobody else's on the operator's host.
    const taken = [estateAuthorityPort, 8794, 8795, ...Object.values(publicationStations).flatMap((s) => [s.authorityPort, s.publicationPort])];
    expect(estatePublicationPort).toBe(8799);
    expect(taken).not.toContain(estatePublicationPort);
  });

  it('mints at the estate exchange’s publication path only, for the status roles and the configured accreditor roles', async () => {
    const bearer = 'e'.repeat(40);
    const issuerCaller = estatePublicationCaller('hope'), accreditors = estateSecondCaller('ap1-accreditors-v1');
    expect(estatePublicationExchange).toBe('https://10.60.1.5:9451/v1/estate-publication-workload');
    // The authority's path mints for the authority's caller only, and the publication path for neither of its own.
    expect(() => pilotExchange(bearer, fetch, issuerCaller, estateExchange)).toThrow('email_authority_refused');
    expect(() => pilotExchange(bearer, fetch, estateCaller('hope'), estatePublicationExchange)).toThrow('email_authority_refused');
    const sent: unknown[] = [];
    const send = (async (url: string, init: RequestInit) => { sent.push([url, JSON.parse(String(init.body))]); return Response.json({ token: 'x'.repeat(40) }); }) as typeof fetch;
    await pilotExchange(bearer, send, issuerCaller, estatePublicationExchange, publicationRoles)({ role: 'bitstring', subject: 'hope-issuer-v1-bitstring', ttlSeconds: 30 });
    await pilotExchange(bearer, send, accreditors, estatePublicationExchange, ['root-status'])({ role: 'root-status' as never, subject: 'ap1-accreditors-v1-root-status', ttlSeconds: 30 });
    expect(sent).toEqual([[estatePublicationExchange, { role: 'bitstring', subject: 'hope-issuer-v1-bitstring', ttlSeconds: 30 }], [estatePublicationExchange, { role: 'root-status', subject: 'ap1-accreditors-v1-root-status', ttlSeconds: 30 }]]);
    await expect(pilotExchange(bearer, send, issuerCaller, estatePublicationExchange, publicationRoles)({ role: 'vc', subject: 'hope-issuer-v1-vc', ttlSeconds: 30 })).rejects.toThrow('email_authority_refused');
    await expect(pilotExchange(bearer, send, accreditors, estatePublicationExchange, ['root-status'])({ role: 'town-status' as never, subject: 'ap1-accreditors-v1-town-status', ttlSeconds: 30 })).rejects.toThrow('email_authority_refused');
    expect(emailWorkload).toBeTypeOf('function');
  });

  it('signs an accreditor list only for a configured entry, within its hour, and adds nothing of its own', async () => {
    const account = 'eip155:41:' + hex('a');
    const config = accreditorListsConfig({ maxPerHour: 2, entries: [{ account, keyId: 'acc-key-a', role: 'bitstring' }, { account: 'eip155:41:' + hex('b'), keyId: 'acc-key-b', role: 'token' }] }, 'hope');
    const asked: unknown[] = [];
    let at = 1_800_000_000_000, down = false;
    const counts = new Map<string, number[]>();
    const sign = createAccreditorLists(config, { now: () => at,
      ledger: { attempt(kind, now, max) { const seen = (counts.get(kind) ?? []).filter((t) => t > now - 3600); if (seen.length >= max) return false; counts.set(kind, [...seen, now]); return true; } },
      async sign(request) { if (down) throw Error('key service away'); asked.push({ ...request, message: new TextDecoder().decode(request.message) }); return new Uint8Array(64).fill(7); } });
    const request = { account, keyId: 'acc-key-a', signingInput: 'aGVhZGVy.cGF5bG9hZA' };
    expect(await sign(request)).toEqual({ signature: Buffer.from(new Uint8Array(64).fill(7)).toString('base64url') });
    expect(asked).toEqual([{ tenant: 'hope-accreditors-v1', role: 'bitstring', keyId: 'acc-key-a', message: request.signingInput }]);
    for (const bad of [{ ...request, keyId: 'acc-key-b' }, { ...request, account: 'eip155:41:' + hex('c') }, { ...request, signingInput: 'a.b.c' }, { ...request, role: 'token' }, { ...request, tenant: 'other' }, null])
      await expect(sign(bad)).rejects.toThrow('publication_refused');
    expect(asked).toHaveLength(1);
    down = true;
    await expect(sign(request)).rejects.toThrow('publication_unavailable');
    down = false;
    // Two in the hour were asked for this account: the third waits. Another account has its own hour.
    await expect(sign(request)).rejects.toThrow('publication_refused');
    expect(await sign({ account: 'eip155:41:' + hex('b'), keyId: 'acc-key-b', signingInput: 'a.b' })).toHaveProperty('signature');
    at += 3_601_000;
    expect(await sign(request)).toHaveProperty('signature');
    expect(ACCREDITOR_LIST_PATH).toBe('/v1/estate-publication/accreditor-list');
  });

  it('asks through the private binding only, and accepts nothing but four signatures', async () => {
    const head = { type: 'CredentialStatusHeadV1' as const, issuer: pins.issuer, sequence: 1, count: 0, inventoryDigest: hex('4', 64) };
    const lists = { revocation: 'a.b', suspension: 'c.d', token: 'e.f' };
    const token = 't'.repeat(43), sig = (c: string) => Buffer.from(new Uint8Array(64).fill(c.charCodeAt(0))).toString('base64url');
    const good = { lists: { revocation: sig('r'), suspension: sig('s'), token: sig('t') }, revision: sig('v') };
    const seen: { url: string; init: RequestInit }[] = [];
    const service = (answer: () => Response) => ({ fetch: async (url: string, init?: RequestInit) => { seen.push({ url, init: init! }); return answer(); } });
    const answer = await estatePublicationClient(service(() => Response.json(good)), token, 'hope')({ head, lists });
    expect([answer.revocation[0], answer.suspension[0], answer.token[0], answer.revision[0], answer.revision.length]).toEqual([114, 115, 116, 118, 64]);
    expect(seen[0]!.url).toBe('https://estate-publication.internal' + ESTATE_PUBLICATION_PATH);
    expect((seen[0]!.init.headers as Record<string, string>)['x-ap-authorization']).toBe('Bearer ' + token);
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ estate: 'hope', head, lists });
    await expect(estatePublicationClient(undefined, token, 'hope')({ head, lists })).rejects.toThrow('estate_publication_not_bound');
    await expect(estatePublicationClient(service(() => Response.json(good)), 'short', 'hope')({ head, lists })).rejects.toThrow('estate_publication_not_bound');
    await expect(estatePublicationClient(service(() => Response.json({ error: 'x' }, { status: 403 })), token, 'hope')({ head, lists })).rejects.toThrow('estate_publication_refused');
    await expect(estatePublicationClient(service(() => Response.json({ ...good, more: 1 })), token, 'hope')({ head, lists })).rejects.toThrow('estate_publication_unavailable');
    await expect(estatePublicationClient(service(() => Response.json({ ...good, revision: 'short' })), token, 'hope')({ head, lists })).rejects.toThrow('estate_publication_unavailable');
    await expect(estatePublicationClient(service(() => Response.json({ ...good, lists: { ...good.lists, evidenceToken: 'x' } })), token, 'hope')({ head, lists })).rejects.toThrow('estate_publication_unavailable');
    await expect(estatePublicationClient(service(() => { throw Error('down'); }), token, 'hope')({ head, lists })).rejects.toThrow('estate_publication_unavailable');
  });
});
