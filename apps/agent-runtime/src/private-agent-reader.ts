// Spec 470 T25. AP1 production adapter for the narrow Home account profile.
// The broker computes every digest. This adapter has no transaction transport,
// caller-selected RPC, deployment target, verifier bytecode or factory method.
import {
  concatHex, decodeAbiParameters, decodeFunctionData, encodeAbiParameters, encodeFunctionData,
  keccak256, parseAbi, parseAbiParameters, toHex, zeroAddress, zeroHash, type Hex,
} from 'viem';
import { z } from 'zod';
import { addr, descriptor } from '@ap-home/shared/private-agent';
import { finalitySource, type Checkpoint, type Finality } from '@ap-home/shared/verified-chain';
import type { PrivateAgentPorts, PrivateAgentReader } from './private-agent-gate.js';
import { ap3 } from './private-agent-reader-ap3.js';
import { faithnet } from './private-agent-reader-faithnet.js';
import { ap1, type CodePin } from './private-agent-reader-ap1.js';
import { probe } from './private-agent-reader-probe.js';

type Settings = Pick<PrivateAgentPorts, 'chainId' | 'factory' | 'agreementDigest' | 'manager' | 'enforcers'>;
type Profile = (typeof ap1 | typeof ap3 | typeof faithnet) & { previousImplementation?: CodePin };
const profiles: readonly Profile[] = [ap1, ap3, faithnet];
/** The deployment epoch this program pins for a chain; undefined for a chain it does not know. */
export const pinnedEpoch = (chainId: number): string | undefined => profiles.find(p => p.chainId === chainId)?.epoch;
type Env = { RPC_URL?: string; TOWN_FINALITY?: Finality };
const probeHash = '0xcd7f6882c12f23ea1bb4bf9dc9e24a990c78449a07ec1f243c6a8b379a7474d8';
const slot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const hash = z.string().regex(/^0x(?!0{64}$)[a-f0-9]{64}$/).transform(v => v as Hex);
const bytes = z.string().max(16386).regex(/^0x(?:[a-f0-9]{2})+$/).transform(v => v as Hex);
const describe = z.strictObject({ address: addr, controller: z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('key'), signer: addr }),
  z.strictObject({ kind: z.literal('passkey'), credentialIdDigest: hash, x: hash, y: hash, rpIdHash: hash }),
]) });
const verify = z.strictObject({ plan: descriptor, digest: hash, wrapper: bytes,
  purpose: z.enum(['account-signature', 'delegation-grant']) });
const abi = parseAbi([
  'struct Init { uint8 mode; address[] custodians; address[] trustees; bytes32 credentialIdDigest; uint256 x; uint256 y; bytes32 rpIdHash; }',
  'function createAgentAccount(Init params, uint32[7] timelocks, uint256 salt) returns (address)',
  'function getAddressForAgentAccount(Init params, uint32[7] timelocks, uint256 salt) view returns (address)',
  'function accountBootstrap() view returns (address)',
  'function accountImplementation() view returns (address)',
  'function custodyPolicy() view returns (address)',
  'function isRevoked(bytes32 digest) view returns (bool)',
  'function custodyEpoch() view returns (uint64)',
]);
const envelope = parseAbiParameters('address,bytes,bytes');
const assertion = parseAbiParameters('(bytes,string,uint256,uint256,uint256,uint256,bytes32)');
const suffix = '6492'.repeat(16);
const constructorArgs = [{ type: 'address' }, { type: 'address' }, ...abi[0].inputs, { type: 'bytes32' }, { type: 'bytes' }] as const;
const observation = parseAbiParameters('address,bytes32,address,bytes32,uint64,bytes4');
const controls = { from: zeroAddress, gas: toHex(3_000_000n), value: '0x0' };
const expected = (address: Hex) => '0x' + '0'.repeat(24) + address.slice(2).toLowerCase();
function requireValid(condition: unknown): asserts condition {
  if (!condition) throw Error('private_reader_unavailable');
}

function initialization(c: z.output<typeof describe>['controller']) {
  const pk = c.kind === 'passkey' ? c : null;
  return [{ mode: 0, custodians: c.kind === 'key' ? [c.signer] : [], trustees: [],
    credentialIdDigest: pk?.credentialIdDigest ?? zeroHash, x: pk ? BigInt(pk.x) : 0n,
    y: pk ? BigInt(pk.y) : 0n, rpIdHash: pk?.rpIdHash ?? zeroHash }, [0, 0, 0, 0, 0, 0, 0], 0n] as const;
}

// Rebuild the exact call from the single initial controller. This rejects a
// second custodian, altered time locks, nonzero salt and noncanonical bytes.
function unpack(q: z.output<typeof verify>, pins: Profile) {
  const { plan, wrapper } = q;
  requireValid(plan.chainId === pins.chainId && plan.factory === pins.factory.address &&
    keccak256(plan.factoryCalldata) === plan.initializationDigest && wrapper.endsWith(suffix));
  const body = wrapper.slice(0, -suffix.length) as Hex;
  const tuple = decodeAbiParameters(envelope, body);
  const [factory, data, signature] = tuple;
  requireValid(encodeAbiParameters(envelope, tuple) === body && factory.toLowerCase() === plan.factory &&
    data === plan.factoryCalldata && !signature.endsWith(suffix) && signature.length <= 4098);
  const call = decodeFunctionData({ abi, data });
  requireValid(call.functionName === 'createAgentAccount');
  const { custodians, credentialIdDigest, x, y, rpIdHash } = call.args[0];
  const signer = custodians[0];
  const args = initialization(describe.shape.controller.parse(signer
    ? { kind: 'key', signer: signer.toLowerCase() }
    : { kind: 'passkey', credentialIdDigest, x: toHex(x, { size: 32 }), y: toHex(y, { size: 32 }), rpIdHash }));
  requireValid(encodeFunctionData({ abi, functionName: 'createAgentAccount', args }) === data);
  if (signer) {
    requireValid(signature.length === 132 || signature.length === 134 && signature.startsWith('0x00'));
  } else {
    requireValid(signature.startsWith('0x01'));
    const payload = ('0x' + signature.slice(4)) as Hex;
    const decoded = decodeAbiParameters(assertion, payload);
    requireValid(encodeAbiParameters(assertion, decoded) === payload && decoded[0][6] === credentialIdDigest);
  }
  return { args, signature };
}

type Question = { method: 'eth_chainId' | 'eth_getBlockByNumber' | 'eth_getCode' | 'eth_getStorageAt' | 'eth_call';
  params: unknown[] };
type Batch = (queries: Question[]) => Promise<unknown[]>;
type At = { blockHash: Hex; requireCanonical: true };
const rpc = (url: string): Batch => async queries => {
  requireValid(queries.length > 0 && queries.length <= 50);
  // Batches bypass the gateway's short cache of tag reads. Probes have a
  // separate batch and the RPC never receives a token from a proof.
  // AP1's runtime uses manual redirects like the shared verified-chain port.
  // A 3xx must be refused before reading a body or following a location.
  const r = await fetch(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(6000),
    body: JSON.stringify(queries.map((q, id) => ({ jsonrpc: '2.0', id, ...q }))) });
  requireValid(r.status === 200 && !r.redirected);
  const rows = await r.json();
  requireValid(Array.isArray(rows) && rows.length === queries.length);
  const answers = new Map<number, unknown>();
  for (const row of rows) {
    requireValid(row?.jsonrpc === '2.0' && Number.isInteger(row.id) && row.id >= 0 && row.id < queries.length &&
      !answers.has(row.id) && row.error === undefined && row.result != null);
    answers.set(row.id, row.result);
  }
  return queries.map((_, i) => answers.get(i));
};
const read = (at: At, to: Hex, data: Hex): Question => ({ method: 'eth_call', params: [{ ...controls, to, data }, at] });
const code = (at: At, address: Hex): Question => ({ method: 'eth_getCode', params: [address, at] });
const implementation = (at: At, address: Hex): Question => ({ method: 'eth_getStorageAt', params: [address, slot, at] });
const currentTime = () => Math.floor(Date.now() / 1000);
function fresh(point: Checkpoint | null, epoch: string): asserts point is Checkpoint {
  const now = currentTime();
  requireValid(point && point.epoch === epoch && point.timestamp <= now + 5 && now - point.timestamp <= 120);
}
function atHead(value: unknown, point: Checkpoint) {
  const b = value as Record<string, unknown>;
  requireValid(b?.number === toHex(point.height) && b.hash === point.hash && b.stateRoot === point.stateRoot &&
    b.timestamp === toHex(point.timestamp));
}
function codeHash(value: unknown) {
  requireValid(typeof value === 'string' && /^0x(?:[a-f0-9]{2})+$/.test(value) && !value.startsWith('0xef0100'));
  return keccak256(value as Hex);
}
function checkPins(all: CodePin[], answers: unknown[]) {
  for (const [i, pin] of all.entries()) {
    requireValid(codeHash(answers[2 * i]) === pin.codeHash &&
      answers[2 * i + 1] === (pin.implementation ? expected(pin.implementation.address) : zeroHash));
  }
}

export function createPrivateAgentReader(env: Env, config: Settings): PrivateAgentReader {
  const known = profiles.find(p => p.chainId === config.chainId);
  requireValid(known);
  const profile: Profile = known;
  const { factory, manager, bootstrap, implementation: target, custody } = profile;
  requireValid(config.chainId === profile.chainId && config.factory === factory.address &&
    config.manager === manager.address && hash.safeParse(config.agreementDigest).success &&
    config.enforcers.timestamp === profile.timestamp.address && config.enforcers.allowedTargets === profile.allowedTargets.address &&
    config.enforcers.allowedMethods === profile.allowedMethods.address && keccak256(probe) === probeHash);
  let url: URL;
  try { url = new URL(env.RPC_URL ?? ''); } catch { throw Error('private_reader_configuration'); }
  requireValid(url.origin === profile.gateway && url.pathname === '/' && !url.username && !url.password &&
    !url.hash && url.searchParams.size === 1 && !!url.searchParams.get('k'));
  const batch = rpc(url.href);
  const trusted = env.TOWN_FINALITY;
  requireValid(trusted && typeof trusted.verifiedHead === 'function');
  const finality = finalitySource({ binding: {
    async verifiedHead() {
      try { return await trusted.verifiedHead(); }
      catch { throw Error('finality_unavailable'); }
    },
  } }, fetch, { tries: 5, pauseMs: 450 });
  // One observation may prove a pair of grants. No positive answer, even
  // for a code pin, is reused by another observation or on a retry.
  async function observe(agent: Hex, init?: ReturnType<typeof initialization>, grants: Hex[] = [], simulations: Hex[] = []) {
    const point = await finality.verifiedHead();
    fresh(point, profile.epoch);
    return inspect(point, true);

    // A block can advance between the first and last read. Repeat only
    // on a genuinely newer verified head, with all dependencies pinned
    // again. Never retry a failed signature or a same-height mismatch.
    async function inspect(point: Checkpoint, retry: boolean): Promise<{ state: 'deployed' | 'undeployed'; point: Checkpoint }> {
      const advance = async (next: Checkpoint | null) => {
        fresh(next, profile.epoch);
        requireValid(retry && next.height > point.height && next.timestamp >= point.timestamp && next.hash !== point.hash);
        return inspect(next, false);
      };
      const ahead = (v: unknown) => {
        const n = (v as { number?: string })?.number;
        return typeof n === 'string' && /^0x[1-9a-f][0-9a-f]{0,15}$/.test(n) && BigInt(n) > BigInt(point.height);
      };
      // The node can publish a block before the separate seal verifier
      // has caught up. Only an identical, still-fresh checkpoint can wait.
      async function catchUp() {
        for (let i = 0; i < 4; i++) {
          const next = await finality.verifiedHead();
          fresh(next, profile.epoch);
          if (next.height > point.height) return advance(next);
          requireValid(next.height === point.height && next.hash === point.hash &&
            next.stateRoot === point.stateRoot && next.timestamp === point.timestamp);
          if (i < 3) await new Promise(resolve => setTimeout(resolve, 500));
        }
        throw Error('private_reader_unavailable');
      }
      const at = { blockHash: point.hash, requireCanonical: true } as const;
      const block = (tag: string): Question => ({ method: 'eth_getBlockByNumber', params: [tag, false] });
      const roots: CodePin[] = [factory, bootstrap, custody, target];
      // An estate whose contracts were replaced in place still has deployed accounts on the earlier account code. They
      // move at their owner's next signature, which comes after sign-in, so a plain state read must know them. A proof
      // or an enrollment (init) never accepts one.
      const earlier = init ? undefined : profile.previousImplementation;
      if (earlier) roots.push(earlier);
      if (grants.length) roots.push(manager, profile.timestamp, profile.allowedTargets, profile.allowedMethods);
      const pins: CodePin[] = roots.flatMap(pin => pin.implementation ? [pin, pin.implementation] : [pin]);
      // Only fixed release targets receive these unsigned reads. Pin every
      // read to the same canonical block. No call to an agent or simulation
      // is made until its code, dependencies and any revocations are checked.
      const dependencies = ['accountBootstrap', 'custodyPolicy', 'accountImplementation'] as const;
      const reads = dependencies.map(functionName => read(at, factory.address, encodeFunctionData({ abi, functionName })));
      if (init) reads.push(read(at, factory.address, encodeFunctionData({ abi, functionName: 'getAddressForAgentAccount', args: init })));
      for (const digest of grants)
        reads.push(read(at, manager.address, encodeFunctionData({ abi, functionName: 'isRevoked', args: [digest] })));
      const [network, genesis, numbered, latest, runtime, word, ...answers] = await batch([
        { method: 'eth_chainId', params: [] }, block('0x0'), block(toHex(point.height)), block('latest'),
        code(at, agent), implementation(at, agent),
        ...pins.flatMap(pin => [code(at, pin.address), implementation(at, pin.address)]), ...reads,
      ]);
      requireValid(network === toHex(profile.chainId) && (genesis as { number: string }).number === '0x0' &&
        (genesis as { hash: string }).hash === profile.genesisHash);
      atHead(numbered, point);
      if (retry && ahead(latest)) return catchUp();
      atHead(latest, point);
      const deployed = runtime !== '0x';
      if (deployed) requireValid(!init && codeHash(runtime) === profile.proxyCodeHash &&
        (word === expected(target.address) || !!earlier && word === expected(earlier.address)));
      else requireValid(word === zeroHash);
      checkPins(pins, answers);
      const [boot, policy, account, binding, ...revoked] = answers.slice(2 * pins.length);
      requireValid(boot === expected(bootstrap.address) && policy === expected(custody.address) && account === expected(target.address));
      if (init) requireValid(binding === expected(agent));
      requireValid(revoked.length === grants.length && revoked.every(v => v === zeroHash));
      if (deployed) {
        const [epoch] = await batch([read(at, agent, encodeFunctionData({ abi, functionName: 'custodyEpoch' }))]);
        requireValid(typeof epoch === 'string' && /^0x0{48}[0-9a-f]{16}$/.test(epoch));
      }
      if (simulations.length) {
        fresh(point, profile.epoch);
        const results = await batch(simulations.map(data => ({ method: 'eth_call', params: [{ ...controls, data }, at] })));
        const expectedResult = encodeAbiParameters(observation, [agent, profile.proxyCodeHash, target.address,
          target.codeHash, 0n, '0x1626ba7e']);
        requireValid(results.every(v => v === expectedResult));
      }
      const [exit, [current]] = await Promise.all([finality.verifiedHead(), batch([block('latest')])]);
      fresh(exit, profile.epoch);
      if (retry && exit.height > point.height) return advance(exit);
      requireValid(exit.hash === point.hash && exit.height === point.height && exit.timestamp === point.timestamp &&
        exit.stateRoot === point.stateRoot);
      if (retry && ahead(current)) return catchUp();
      atHead(current, point);
      return { state: deployed ? 'deployed' : 'undeployed', point };
    }
  }
  async function bounded<T>(work: () => Promise<T>, denied: T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const start = Date.now();
    try {
      const value = await Promise.race([work(), new Promise<T>(resolve => {
        timer = setTimeout(() => resolve(denied), 12000);
      })]);
      const elapsed = Date.now() - start;
      return elapsed >= 0 && elapsed < 12000 ? value : denied;
    } catch { return denied; }
    finally { clearTimeout(timer); }
  }
  // Return only the very checkpoint on which the factory, code, signature and revocation checks agreed.
  type Input = Parameters<PrivateAgentReader['verify']>[0];
  function verifyProofs(inputs: [Input] | [Input, Input]) {
    return bounded(async () => {
      const first = verify.parse(inputs[0]);
      const { plan } = first;
      const proofs = [first];
      if (inputs.length === 2) {
        const second = verify.parse(inputs[1]);
        requireValid(first.purpose === 'delegation-grant' && second.purpose === 'delegation-grant' &&
          first.digest !== second.digest && second.plan.address === plan.address &&
          second.plan.factoryCalldata === plan.factoryCalldata);
        proofs.push(second);
      }
      // unpack checks the complete plan, including chain, factory and
      // initialization digest, for each wrapper before making any RPC.
      const decoded = proofs.map(q => unpack(q, profile));
      const simulations = proofs.map((q, i) => concatHex([probe, encodeAbiParameters(constructorArgs,
        [factory.address, plan.address, ...decoded[i]!.args, q.digest, decoded[i]!.signature])]));
      const grants = proofs.filter(q => q.purpose === 'delegation-grant').map(q => q.digest);
      const { state, point } = await observe(plan.address, decoded[0]!.args, grants, simulations);
      return state === 'undeployed' ? { block: point.height, epoch: point.epoch, checkedAt: Math.floor(Date.now() / 1000) } : null;
    }, null);
  }
  const verifyAt = (input: Input) => verifyProofs([input]);
  return {
    verifyAt,
    verifyPairAt: (first, second) => verifyProofs([first, second]),
    state(agent) {
      return bounded(async () => (await observe(addr.parse(agent))).state, 'unavailable' as const);
    },
    describe(input) {
      return bounded(async () => {
        const { address, controller } = describe.parse(input);
        const args = initialization(controller);
        requireValid((await observe(address, args)).state === 'undeployed');
        const factoryCalldata = encodeFunctionData({ abi, functionName: 'createAgentAccount', args });
        return { address, factory: factory.address, chainId: profile.chainId, factoryCalldata,
          initializationDigest: keccak256(factoryCalldata) };
      }, null);
    },
    async verify(input) { return (await verifyAt(input)) !== null; },
  };
}
