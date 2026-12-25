// THE REVISION EVIDENCE BROKER: its pins, its ledger over SQLite, its configuration and the Worker's client. The
// decision itself is exercised end to end, with a real publication and a key service that applies the real evidence
// rules, in apps/vault/test/estate-issuer-worker.test.ts.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { checkRevisionRequest, ledgerAllows, REVISION_EVIDENCE_PATH, revisionBrokerPins, revisionEvidenceClient, type RevisionBrokerPins } from '../src/evidence/revision-broker.js';
import { revisionBrokerConfig, revisionLedger, REVISION_BROKER_PORT } from '../src/evidence/revision-server.js';
import { publicationStations } from '../src/issuer-publication-stations.js';

const hex = (c: string, n = 40) => ('0x' + c.repeat(n)) as `0x${string}`;
const pins: RevisionBrokerPins = { estate: 'hope', issuer: 'eip155:41:' + hex('1'), homeOrigin: 'https://home.hope.example',
  lists: ['issuer-key:vc-jose:hope-connect-1', 'issuer-key:sd-jwt:hope-connect-1'], tenantId: 'hope', keyId: '11111111-2222-4333-8444-555555555555',
  publicationKeyId: 'issuer-publication:hope-connect-1', evidence: { issuer: 'https://revision-evidence.example', audience: 'key-service-revision' },
  chainId: 41, townEpoch: 'ep_town', resolver: hex('2'), predicate: hex('5', 64), maxPerHour: 6 };

describe('the revision evidence broker', () => {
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

  it('keeps a ledger in which the sequence never goes down and the hour has a ceiling', () => {
    const db = new DatabaseSync(':memory:');
    const hope = revisionLedger(db, 'hope', true), other = revisionLedger(db, 'other');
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
    db.close();
    expect(ledgerAllows(null, 0, { sequence: 1, issuedAt: 1, maxPerHour: 1 })).toBe(true);
  });

  it('accepts a configuration only when no two estates share a caller, an issuer or a key', () => {
    const managed = { keyUrl: 'https://opvault.vault.azure.net/keys/revision/' + 'a'.repeat(32), publicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }, clientId: '11111111-2222-4333-8444-555555555555' };
    const estate = (name: string, c: string) => ({ pins: { ...pins, estate: name, issuer: 'eip155:41:' + hex(c), keyId: pins.keyId.replace(/5$/, c), publicationKeyId: 'issuer-publication:' + name + '-connect-1' },
      rpcUrl: 'https://rpc.example', finalityUrl: 'https://finality.example', callerSha256: c.repeat(64) });
    expect(revisionBrokerConfig(JSON.stringify({ managed, estates: [estate('hope', '1'), estate('faith', '3')] })).estates).toHaveLength(2);
    expect(() => revisionBrokerConfig(JSON.stringify({ managed, estates: [estate('hope', '1'), { ...estate('faith', '3'), callerSha256: '1'.repeat(64) }] }))).toThrow('revision_broker_not_configured');
    expect(() => revisionBrokerConfig(JSON.stringify({ managed, estates: [estate('hope', '1'), estate('hope', '3')] }))).toThrow('revision_broker_not_configured');
    expect(() => revisionBrokerConfig(JSON.stringify({ managed, estates: [{ ...estate('hope', '1'), rpcUrl: 'http://rpc.example' }] }))).toThrow('revision_broker_not_configured');
    expect(() => revisionBrokerConfig(JSON.stringify({ managed, estates: [] }))).toThrow('revision_broker_not_configured');
    // Its port is nobody else's on the operator's machine.
    const taken = [8791, 8794, 8795, ...Object.values(publicationStations).flatMap((s) => [s.authorityPort, s.publicationPort])];
    expect(taken).not.toContain(REVISION_BROKER_PORT);
  });

  it('asks through the private binding only, and accepts nothing but one evidence token', async () => {
    const head = { type: 'CredentialStatusHeadV1' as const, issuer: pins.issuer, sequence: 1, count: 0, inventoryDigest: hex('4', 64) };
    const token = 't'.repeat(43), good = 'a.b.' + 'c'.repeat(86);
    const seen: { url: string; init: RequestInit }[] = [];
    const service = (answer: () => Response) => ({ fetch: async (url: string, init?: RequestInit) => { seen.push({ url, init: init! }); return answer(); } });
    expect(await revisionEvidenceClient(service(() => Response.json({ evidenceToken: good })), token, 'hope')({ signingInput: 'h.c', head })).toBe(good);
    expect(seen[0]!.url).toBe('https://revision-evidence.internal' + REVISION_EVIDENCE_PATH);
    expect((seen[0]!.init.headers as Record<string, string>)['x-ap-authorization']).toBe('Bearer ' + token);
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ estate: 'hope', signingInput: 'h.c', head });
    await expect(revisionEvidenceClient(undefined, token, 'hope')({ signingInput: 'h.c', head })).rejects.toThrow('revision_evidence_not_bound');
    await expect(revisionEvidenceClient(service(() => Response.json({})), 'short', 'hope')({ signingInput: 'h.c', head })).rejects.toThrow('revision_evidence_not_bound');
    await expect(revisionEvidenceClient(service(() => Response.json({ error: 'x' }, { status: 403 })), token, 'hope')({ signingInput: 'h.c', head })).rejects.toThrow('revision_evidence_refused');
    await expect(revisionEvidenceClient(service(() => Response.json({ evidenceToken: good, more: 1 })), token, 'hope')({ signingInput: 'h.c', head })).rejects.toThrow('revision_evidence_unavailable');
    await expect(revisionEvidenceClient(service(() => { throw Error('down'); }), token, 'hope')({ signingInput: 'h.c', head })).rejects.toThrow('revision_evidence_unavailable');
  });
});
