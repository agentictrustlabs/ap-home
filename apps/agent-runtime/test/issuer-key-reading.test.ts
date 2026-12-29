// ONE ISSUER-KEY READING PER REQUEST, AT A VERIFIED FINAL HEAD (Ring 0 spec 466 §11.4 V3).
// The chain here is a table this test owns; every read the reading makes is recorded, with the block it named.
import { describe, expect, it } from 'vitest';
import { computeFacetHash } from '@agenticprimitives/privacy-credentials';
import { decodeFunctionData, encodeFunctionResult, zeroAddress, zeroHash, type Abi, type Hex } from 'viem';
import { ISSUER_FACET_CREDENTIAL_TYPE, ISSUER_FACET_SCHEMA_ID, estateIssuerFacet, facetAnchor, facetDigestOf, type EstateIssuerV1 } from '@ap-home/shared/estate-issuer';
import { ISSUER_KEY_READ_ABIS, issuerKeyReading, jsonRpcBatch, type RpcCall } from '@ap-home/shared/issuer-key-reading';
const attestationRegistryReadAbi = ISSUER_KEY_READ_ABIS.registry;
import type { FinalBlock } from '@ap-home/shared/verified-chain';
import { requestIssuerKeyReadings } from '../src/issuer-key-reading.js';

const AGENT = '0x9b3dee9f4efef3f0e3710afb9c1994990e5a9799' as const;
const REGISTRY = '0xeb566b8d95ac7fc295491db3a30e064e94cfe25c' as const;
const HEAD: FinalBlock = { number: 7000n, hash: ('0x' + 'ab'.repeat(32)) as Hex, stateRoot: ('0x' + 'cd'.repeat(32)) as Hex, timestamp: 1_800_000_000n };
const NOW = Date.parse('2026-12-26T12:00:00Z');
const ERC1271 = [{ type: 'function', name: 'isValidSignature', stateMutability: 'view',
  inputs: [{ name: 'hash', type: 'bytes32' }, { name: 'signature', type: 'bytes' }], outputs: [{ type: 'bytes4' }] }] as const;
const jwk = (n: string) => ({ kty: 'EC', crv: 'P-256', x: n.repeat(43), y: 'B'.repeat(43) });

async function issuerOf(): Promise<EstateIssuerV1> {
  const facets = await Promise.all((['es256-vc-jose', 'es256-sd-jwt'] as const).map(async (suite, i) => {
    const facet = estateIssuerFacet({ homeOrigin: 'https://home.example', agent: AGENT, estate: 'hope', suite, publicKeyJwk: jwk(i ? 'C' : 'A'), validFrom: '2026-12-01T00:00:00.000Z' });
    const facetHash = await computeFacetHash(facet);
    const attestation = facetAnchor({ agent: AGENT, facetDigest: facetDigestOf(facetHash), chainId: 3432073, attestationRegistry: REGISTRY }).uid;
    return { suite, akcsKeyId: 'key-' + i, document: { facet, facetHash, signature: ('0x' + '11'.repeat(65)) as Hex }, attestation };
  }));
  return { type: 'ap.estate-issuer.v1', statusMode: 'vault', agent: AGENT, chainId: 3432073, attestationRegistry: REGISTRY, facets } as EstateIssuerV1;
}

/** The chain as this test says it is. */
async function world(issuer: EstateIssuerV1) {
  const state = {
    code: '0x6080604052' as Hex | '0x',
    magic: '0x1626ba7e' as Hex,
    /** uid → row; a uid not here is a revert. */
    rows: new Map<string, Record<string, unknown>>(),
    revoked: new Set<string>(),
    canonical: HEAD.hash as Hex,
    transport: false,
    headFails: false,
  };
  for (const f of issuer.facets) {
    const digest = facetDigestOf(f.document.facetHash);
    state.rows.set(f.attestation.toLowerCase(), {
      uid: f.attestation, schemaId: ISSUER_FACET_SCHEMA_ID, credentialType: ISSUER_FACET_CREDENTIAL_TYPE, credentialHash: digest, refUID: zeroHash,
      bilateralConsentRef: zeroHash, offchainCredentialStatusList: zeroHash, epochBucket: 1n, revocationEpochBucket: 0n,
      subject: AGENT, party2: zeroAddress, issuer: AGENT });
  }
  const sent: RpcCall[][] = [];
  const one = (c: RpcCall): { result: unknown } | null => {
    if (c.method === 'eth_getBlockByNumber') return { result: { number: c.params[0], hash: state.canonical } };
    if (c.method === 'eth_getCode') return { result: state.code };
    if (c.method !== 'eth_call') return null;
    const { to, data } = c.params[0] as { to: string; data: Hex };
    if (to.toLowerCase() === AGENT) return { result: encodeFunctionResult({ abi: ERC1271, functionName: 'isValidSignature', result: state.magic }) };
    const call = decodeFunctionData({ abi: attestationRegistryReadAbi as Abi, data });
    if (call.functionName === 'getAttestation') {
      const row = state.rows.get(String(call.args![0]).toLowerCase());
      return row ? { result: encodeFunctionResult({ abi: attestationRegistryReadAbi as Abi, functionName: 'getAttestation', result: row }) } : null;
    }
    if (call.functionName === 'isContentRevoked')
      return { result: encodeFunctionResult({ abi: attestationRegistryReadAbi as Abi, functionName: 'isContentRevoked', result: state.revoked.has(String(call.args![0]).toLowerCase()) || state.revoked.has('*') }) };
    return null;
  };
  let heads = 0;
  return {
    state, sent,
    heads: () => heads,
    deps: {
      nowMs: NOW,
      head: { head: async () => { heads++; if (state.headFails) throw Error('no_verified_head'); return HEAD; } },
      batch: async (calls: readonly RpcCall[]) => { sent.push([...calls]); if (state.transport) throw Error('chain_reader_unavailable'); return calls.map(one); },
    },
  };
}
const KEY = 'issuer-key:vc-jose:hope-connect-1';
const pins = (calls: RpcCall[]) => calls.filter((c) => c.method !== 'eth_getBlockByNumber').map((c) => c.params[1]);

describe('the issuer-key reading (spec 466 V3)', () => {
  it('is one batch, for the key in use only, every read pinned to the verified final head by hash', async () => {
    const issuer = await issuerOf();
    const w = await world(issuer);
    const out = await issuerKeyReading(issuer, KEY, w.deps);
    expect(out.liveness).toMatchObject({ keyId: KEY, live: true });
    expect(out.block).toEqual({ number: 7000n, hash: HEAD.hash });
    expect(w.heads()).toBe(1);
    // One request to the reader: the account's class, its ERC-1271 answer, the anchor row, its content's revocation,
    // and the node's own block at that height.
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.map((c) => c.method).sort()).toEqual(['eth_call', 'eth_call', 'eth_call', 'eth_getBlockByNumber', 'eth_getCode']);
    expect(out).toMatchObject({ reads: 5, batches: 1 });
    for (const pin of pins(w.sent[0]!)) expect(pin).toEqual({ blockHash: HEAD.hash, requireCanonical: true });
    // Never a tag, and never the other key facet's anchor.
    const all = JSON.stringify(w.sent);
    expect(all).not.toMatch(/"latest"|"finalized"|"pending"/);
    expect(all).not.toContain(issuer.facets[1]!.attestation.slice(2).toLowerCase());
  });

  it('a retired key is not live: its anchored content is revoked on chain', async () => {
    const issuer = await issuerOf();
    const w = await world(issuer);
    w.state.revoked.add('*');
    const out = await issuerKeyReading(issuer, KEY, w.deps);
    expect(out.liveness).toMatchObject({ live: false });
  });

  it('a key the issuer agent no longer signs for, an anchor that is gone and an account with no code are not live', async () => {
    const issuer = await issuerOf();
    const badSig = await world(issuer);
    badSig.state.magic = '0xffffffff';
    expect((await issuerKeyReading(issuer, KEY, badSig.deps)).liveness).toMatchObject({ live: false });
    const noRow = await world(issuer);
    noRow.state.rows.clear();
    expect((await issuerKeyReading(issuer, KEY, noRow.deps)).liveness).toMatchObject({ live: false });
    const noCode = await world(issuer);
    noCode.state.code = '0x';
    expect((await issuerKeyReading(issuer, KEY, noCode.deps)).liveness).toMatchObject({ live: false });
  });

  it('a key whose validity window has not begun or has ended is not live', async () => {
    const issuer = await issuerOf();
    const w = await world(issuer);
    expect((await issuerKeyReading(issuer, KEY, { ...w.deps, nowMs: Date.parse('2026-11-01T00:00:00Z') })).liveness).toMatchObject({ live: false, reason: 'issuer_key_not_valid' });
  });

  it('with no verified head nothing is read and the key is not live; nothing falls back to the latest block', async () => {
    const issuer = await issuerOf();
    const w = await world(issuer);
    w.state.headFails = true;
    const out = await issuerKeyReading(issuer, KEY, w.deps);
    expect(out.liveness).toMatchObject({ live: false });
    expect(out).toMatchObject({ reads: 0, batches: 0 });
    expect(w.sent).toEqual([]);
  });

  it('a head the node no longer holds at that height, and a reader that cannot be reached, are not live', async () => {
    const issuer = await issuerOf();
    const moved = await world(issuer);
    moved.state.canonical = ('0x' + 'ee'.repeat(32)) as Hex;
    expect((await issuerKeyReading(issuer, KEY, moved.deps)).liveness).toMatchObject({ live: false, reason: 'unreadable: head_not_canonical' });
    const down = await world(issuer);
    down.state.transport = true;
    expect((await issuerKeyReading(issuer, KEY, down.deps)).liveness).toMatchObject({ live: false });
  });

  it('a read the check asks for that the batch did not carry is made at the same block, and decides', async () => {
    const issuer = await issuerOf();
    const w = await world(issuer);
    // The anchored row names a second party, so its content id is not the one the batch guessed.
    const row = w.state.rows.get(issuer.facets[0]!.attestation.toLowerCase())!;
    row.party2 = '0x00000000000000000000000000000000000000aa';
    w.state.revoked.add('*');
    const out = await issuerKeyReading(issuer, KEY, w.deps);
    expect(out.liveness).toMatchObject({ live: false });
    expect(w.sent).toHaveLength(2);
    expect(w.sent[1]).toHaveLength(1);
    expect(pins(w.sent[1]!)).toEqual([{ blockHash: HEAD.hash, requireCanonical: true }]);
  });

  it('a key id the issuer does not have has no reading', async () => {
    const issuer = await issuerOf();
    const w = await world(issuer);
    expect(await issuerKeyReading(issuer, 'issuer-key:vc-jose:another-connect-1', w.deps)).toEqual({ liveness: undefined, reads: 0, batches: 0 });
    expect(w.heads()).toBe(0);
  });
});

describe('one reading per request', () => {
  it('two credentials signed with one key share one reading; an unbound runtime has none', async () => {
    const issuer = await issuerOf();
    const w = await world(issuer);
    const lines: unknown[] = [];
    const liveFacet = requestIssuerKeyReadings(issuer, () => ({ head: w.deps.head, batch: w.deps.batch }), () => NOW, (l) => lines.push(l));
    const [a, b] = await Promise.all([liveFacet(KEY), liveFacet(KEY)]);
    expect(a).toMatchObject({ live: true });
    expect(b).toBe(a);
    expect(await liveFacet(KEY)).toBe(a);
    expect(w.heads()).toBe(1);
    expect(w.sent).toHaveLength(1);
    // The operator's line carries counts and a duration, and nothing that names a key, an agent or a block.
    expect(lines).toEqual([{ kind: 'issuer_key_reading', live: true, reads: 5, batches: 1, ms: 0 }]);

    const unbound = requestIssuerKeyReadings(issuer, () => { throw Error('finality_binding_invalid'); }, () => NOW, () => undefined);
    expect(await unbound(KEY)).toEqual({ keyId: KEY, live: false, reason: 'unreadable: finality_binding_invalid' });
    expect(await unbound('issuer-key:vc-jose:another-connect-1')).toBeUndefined();
  });
});

describe('the JSON-RPC batch', () => {
  const reply = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  it('is one request; answers are matched by id; an error, a missing or a repeated answer is no answer', async () => {
    let bodies: unknown[] = [];
    const batch = jsonRpcBatch('https://reader.example.test', async (_url, init) => {
      const sent = JSON.parse(String(init!.body)) as Array<{ id: number }>;
      bodies.push(sent);
      return new Response(JSON.stringify([
        { jsonrpc: '2.0', id: sent[2]!.id, result: '0x03' }, { jsonrpc: '2.0', id: sent[0]!.id, result: '0x01' },
        { jsonrpc: '2.0', id: sent[1]!.id, error: { code: 3, message: 'reverted' } },
        { jsonrpc: '2.0', id: sent[3]!.id, result: '0x04' }, { jsonrpc: '2.0', id: sent[3]!.id, result: '0x05' },
      ]));
    });
    const calls = [1, 2, 3, 4, 5].map((n) => ({ method: 'eth_call', params: [n] }));
    expect(await batch(calls)).toEqual([{ result: '0x01' }, null, { result: '0x03' }, null, null]);
    expect(bodies).toHaveLength(1);
  });
  it('refuses a reader that is not https, and throws on any answer that is not a 200 list', async () => {
    expect(() => jsonRpcBatch('http://reader.example.test')).toThrow('chain_reader_invalid');
    await expect(jsonRpcBatch('https://reader.example.test', reply({ error: 'rate limited' }, 429))([{ method: 'eth_chainId', params: [] }])).rejects.toThrow('chain_reader_unavailable');
    await expect(jsonRpcBatch('https://reader.example.test', reply({ result: '0x1' }))([{ method: 'eth_chainId', params: [] }])).rejects.toThrow('chain_reader_refused');
  });
});
