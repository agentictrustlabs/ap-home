// A STAND-IN TOWN CHAIN behind the two doors a Worker has to it: its own JSON-RPC reader (single calls and batches)
// and the finality service. It answers the reads the estate's issuance makes and records every request: which Worker
// sent it, what was asked, and the block each read named. Everything above it is the real code.
import { decodeFunctionData, encodeFunctionResult, recoverAddress, zeroAddress, zeroHash, type Abi, type Address, type Hex } from 'viem';
import { custodyEpochAbi, erc1271Abi, isRevokedAbi, universalSignatureValidatorAbi } from '@agenticprimitives/chain-state-viem';
import { APPROVED_DIGEST_SENTINEL } from '@agenticprimitives/delegation';
import { computeFacetHash } from '@agenticprimitives/privacy-credentials';
import { ISSUER_FACET_CREDENTIAL_TYPE, ISSUER_FACET_SCHEMA_ID, estateIssuerFacet, facetAnchor, facetDigestOf } from '@ap-home/shared/estate-issuer';
import { ISSUER_KEY_READ_ABIS } from '@ap-home/shared/issuer-key-reading';

export type TownWorker = 'authority' | 'approver' | 'signer';
type Call = { id: number; method: string; params: [never, never] };
const b32 = (n: number, fill: string) => ('0x' + n.toString(16).padStart(8, '0') + fill.repeat(56)) as Hex;
const custodyAbi = (['isCustodian', 'hasPasskey'] as const).map((name) => ({ type: 'function', name, stateMutability: 'view',
  inputs: [{ name: 'x', type: name === 'isCustodian' ? 'address' : 'bytes32' }], outputs: [{ type: 'bool' }] }));
const abi = [...custodyAbi, ...isRevokedAbi, ...custodyEpochAbi, ...universalSignatureValidatorAbi, ...erc1271Abi, ...ISSUER_KEY_READ_ABIS.registry] as unknown as Abi;

export function townChain(input: { chainId: number; issuer: Address; approved: ReadonlySet<Hex>; revoked: ReadonlySet<Hex>; now(): number; wait?: () => Promise<void> }) {
  const state = {
    height: 100, chainId: input.chainId,
    /** Heights whose block this node no longer holds. */
    orphaned: new Set<number>(),
    custodian: true, facetRevoked: false,
    /** Each question to the finality service is answered with the next block. */
    advance: false,
    /** Called after each request is recorded, before it is answered. */
    onRequest: undefined as ((worker: TownWorker, asked: string[]) => void) | undefined,
  };
  const requests: { worker: TownWorker; asked: string[]; blocks: string[] }[] = [];
  const heads: { worker: TownWorker; height: number }[] = [];
  const rows = new Map<string, Record<string, unknown>>();
  const block = (height: number) => ({ height, hash: state.orphaned.has(height) ? b32(height, 'e') : b32(height, 'a'), stateRoot: b32(height, 'b'), timestamp: input.now() - 20 + (height - 100) });
  const times = new Map<number, number>();
  const timed = (height: number) => { const at = block(height); if (!times.has(height)) times.set(height, at.timestamp); return { ...at, timestamp: times.get(height)! }; };

  async function answer(c: Call): Promise<{ asked: string; block?: string; result?: unknown; error?: unknown }> {
    if (c.method === 'eth_chainId') return { asked: 'chainId', result: '0x' + state.chainId.toString(16) };
    if (c.method === 'eth_getBlockByNumber') {
      const b = timed(Number(c.params[0]));
      return { asked: 'block', result: { number: c.params[0], hash: b.hash, stateRoot: b.stateRoot, timestamp: '0x' + b.timestamp.toString(16) } };
    }
    const at = c.params[1] as { blockHash?: string; requireCanonical?: boolean };
    const named = typeof at === 'object' && at.requireCanonical === true ? String(at.blockHash) : 'UNPINNED';
    if (c.method === 'eth_getCode') return { asked: 'code', block: named, result: String(c.params[0]).toLowerCase() === input.issuer.toLowerCase() ? '0x6080604052' : '0x' };
    const { functionName, args } = decodeFunctionData({ abi, data: (c.params[0] as { data: Hex }).data }) as { functionName: string; args: readonly never[] };
    const value = async (): Promise<unknown> => {
      switch (functionName) {
        case 'isCustodian': case 'hasPasskey': return state.custodian;
        case 'isRevoked': return input.revoked.has(args[0]);
        case 'custodyEpoch': return 1n;
        case 'isValidSig': return args[2] === APPROVED_DIGEST_SENTINEL ? input.approved.has(args[1])
          : (await recoverAddress({ hash: args[1], signature: args[2] })).toLowerCase() === String(args[0]).toLowerCase();
        case 'isValidSignature': return '0x1626ba7e';
        case 'getAttestation': return rows.get(String(args[0]).toLowerCase());
        case 'isContentRevoked': return state.facetRevoked;
        default: return undefined;
      }
    };
    const result = await value();
    return { asked: functionName, block: named, ...(result === undefined ? { error: { code: 3 } } : { result: encodeFunctionResult({ abi, functionName, result } as never) }) };
  }
  const url = (worker: TownWorker) => 'https://' + worker + '.reader.example';
  return {
    state, requests, heads, url,
    finality: (worker: TownWorker) => ({ async verifiedHead() {
      await input.wait?.();
      if (state.advance) state.height++;
      heads.push({ worker, height: state.height });
      const b = { ...timed(state.height), hash: b32(state.height, 'a') };
      return { ...b, epoch: 'ep_town' };
    } }),
    /** The reader's answer when `target` is one of this chain's readers. */
    async fetch(target: string, init: RequestInit): Promise<Response | null> {
      const worker = (['authority', 'approver', 'signer'] as const).find((w) => target === url(w));
      if (!worker) return null;
      const body = JSON.parse(String(init.body)) as Call | Call[];
      await input.wait?.();
      const answers = await Promise.all((Array.isArray(body) ? body : [body]).map(answer));
      const asked = answers.map((x) => x.asked);
      requests.push({ worker, asked, blocks: answers.flatMap((x) => x.block ? [x.block] : []) });
      state.onRequest?.(worker, asked);
      const out = answers.map(({ result, error }, i) => ({ jsonrpc: '2.0', id: (Array.isArray(body) ? body : [body])[i]!.id, ...(error ? { error } : { result }) }));
      return Response.json(Array.isArray(body) ? out : out[0]);
    },
    hashAt: (height: number) => b32(height, 'a'),
    /** The estate issuer's public document over these keys, with each facet anchored on this chain. */
    async issuerDocument(estate: string, registry: Address, jwks: Record<'es256-vc-jose' | 'es256-sd-jwt', { kty: string; crv: string; x: string; y: string }>): Promise<string> {
      const facets = await Promise.all((['es256-vc-jose', 'es256-sd-jwt'] as const).map(async (suite, i) => {
        const facet = estateIssuerFacet({ homeOrigin: 'https://home.example', agent: input.issuer, estate, suite, publicKeyJwk: jwks[suite], validFrom: '2026-12-01T00:00:00.000Z' });
        const facetHash = await computeFacetHash(facet), digest = facetDigestOf(facetHash);
        const attestation = facetAnchor({ agent: input.issuer, facetDigest: digest, chainId: input.chainId, attestationRegistry: registry }).uid;
        rows.set(attestation.toLowerCase(), { uid: attestation, schemaId: ISSUER_FACET_SCHEMA_ID, credentialType: ISSUER_FACET_CREDENTIAL_TYPE, credentialHash: digest, refUID: zeroHash,
          bilateralConsentRef: zeroHash, offchainCredentialStatusList: zeroHash, epochBucket: 1n, revocationEpochBucket: 0n, subject: input.issuer, party2: zeroAddress, issuer: input.issuer });
        return { suite, akcsKeyId: 'key-' + i, document: { facet, facetHash, signature: '0x' + '11'.repeat(65) }, attestation };
      }));
      return JSON.stringify({ type: 'ap.estate-issuer.v1', statusMode: 'vault', agent: input.issuer, chainId: input.chainId, attestationRegistry: registry, facets });
    },
  };
}
export type TownChain = ReturnType<typeof townChain>;
