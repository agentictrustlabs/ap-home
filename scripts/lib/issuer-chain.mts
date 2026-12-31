// THE ISSUER ON CHAIN — the chain half of the one-click build's `issuer` step (spec 461 §8.2, scripts/estate-oneclick).
//
// The issuer agent (the estate's connect service agent) speaks for itself, through the custody it has after the build's
// vault-custody step: its custodian is the estate's key-vault interactions key, so every signature here is that key's,
// made in the vault (scripts/lib/vault-accounts.mts) — no raw key is made, read or held.
//   1. atl:agentType = service (I7)                   — userOps from the agent to the profile resolver
//   2. each facet document signed by the agent         — EIP-191 over the facet digest, checked by ERC-1271 before use
//   3. each facet anchored by the agent               — `assertAssociation` sent BY the subject (REG-8), the issuer
//                                                       ceremony's fields (ap-federation publish-issuer-facet.mts)
// Each part reads the chain first and does only what is missing; after a run it reads again and requires every facet
// live (scripts/lib/estate-treasury-chain.mts's rule). It logs addresses, digests and transaction hashes only.
import { AgentAccountClient } from '@agenticprimitives/agent-account';
import { AGENT_TYPE_ID, PREDICATE_ID, agentProfileResolverTypeAbi, buildDeclareAgentTypeCalls } from '@agenticprimitives/agent-naming';
import { computeFacetHash, type IssuerKeyFacetV1, type SignedIssuerKeyFacetV1 } from '@agenticprimitives/privacy-credentials';
import { createPublicClient, encodeFunctionData, http, type Address, type Hex, type LocalAccount } from 'viem';
import { classifiedSignatureVerifier } from '../../apps/shared/src/classified-signature.ts';
import { ATTESTATION_ASSERT_ABI, facetAnchor, facetDigestOf, facetLiveness, type EstateIssuerFacetEntry, type EstateIssuerSuite, type EstateIssuerV1 } from '../../apps/shared/src/estate-issuer.ts';
import { userOpSender } from './agent-userop.mts';
import type { FacetState } from '../estate-oneclick/issuer.mts';
import { CHAIN_POLL_MS } from './chain-poll.mts';

export interface IssuerChainInput {
  estate: string;
  rpcUrl: string;
  chainId: number;
  /** The chain's deployment record (entryPoint, agentAccountFactory, agentProfileResolver, smartAgentPaymaster,
   *  attestationRegistry, universalSignatureValidator). */
  deployment: Record<string, unknown>;
  /** The issuer agent — the estate's connect service agent (estate-oneclick/issuer.mts `issuerAgentOf`). */
  agent: Address;
  /** The facets to publish, one per suite, built over the key vault's issuing keys. */
  facets: Array<{ suite: EstateIssuerSuite; akcsKeyId: string; facet: IssuerKeyFacetV1 }>;
  /** What the declaration already publishes: a document signed before is reused, never signed twice. */
  declared?: EstateIssuerV1 | null;
  /** The status mode the issuer is declared in. Absent: the declared one, or `bootstrap` for a first declaration.
   *  An estate whose issuing keys are on the isolated listener is `vault` from its first declaration. */
  statusMode?: EstateIssuerV1['statusMode'];
  /** The agent's custodian (the vault interactions key) and the gas payer (the vault relay key). Needed with `run`. */
  custodian?: LocalAccount;
  relayer?: LocalAccount;
  /** false: read and say. true: do what is missing, then read again and require every facet live. */
  run: boolean;
  log?: (line: string) => void;
}

export interface IssuerChainState {
  agentTyped: boolean;
  registered: boolean;
  facets: Record<EstateIssuerSuite, FacetState>;
  /** The issuer document the facets make — complete only when every facet is signed. */
  issuer: EstateIssuerV1;
}

const addr = (v: unknown, what: string): Address => {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`the deployment record has no ${what}`);
  return v as Address;
};

export async function issuerOnChain(input: IssuerChainInput): Promise<IssuerChainState> {
  const log = input.log ?? ((l: string) => console.log(l));
  const DEP = input.deployment;
  const REGISTRY = addr(DEP.attestationRegistry, 'attestationRegistry');
  const PROFILE_RESOLVER = addr(DEP.agentProfileResolver, 'agentProfileResolver');
  const agent = input.agent.toLowerCase() as Address;
  const chain = { id: input.chainId, name: 'estate-chain', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [input.rpcUrl] } } } as const;
  const pc = createPublicClient({ pollingInterval: CHAIN_POLL_MS, chain, transport: http(input.rpcUrl) });
  const usv = typeof DEP.universalSignatureValidator === 'string' ? DEP.universalSignatureValidator : undefined;
  const signatures = classifiedSignatureVerifier(pc as never, { usv });

  // The documents: one per facet, reusing the declared signature when it is for THIS facet and still verifies.
  const docs = new Map<EstateIssuerSuite, SignedIssuerKeyFacetV1 | null>();
  async function documentFor(f: IssuerChainInput['facets'][number]): Promise<SignedIssuerKeyFacetV1 | null> {
    const facetHash = await computeFacetHash(f.facet);
    const prior = input.declared?.facets.find((d) => d.suite === f.suite)?.document;
    if (prior && prior.facetHash === facetHash && await signatures.verifyHash({ address: agent, hash: facetDigestOf(facetHash), signature: prior.signature as Hex })) return prior;
    return null;
  }

  async function read(): Promise<IssuerChainState> {
    const registered = (await pc.readContract({ address: PROFILE_RESOLVER, abi: agentProfileResolverTypeAbi, functionName: 'isRegistered', args: [agent] }).catch(() => false)) === true;
    const typeId = registered ? await pc.readContract({ address: PROFILE_RESOLVER, abi: agentProfileResolverTypeAbi, functionName: 'getBytes32Property', args: [agent, PREDICATE_ID.agentType] }).catch(() => null) : null;
    const entries: EstateIssuerFacetEntry[] = [];
    const facets = {} as Record<EstateIssuerSuite, FacetState>;
    for (const f of input.facets) {
      const doc = docs.get(f.suite) ?? await documentFor(f);
      docs.set(f.suite, doc);
      if (!doc) { facets[f.suite] = 'none'; continue; }
      const anchor = facetAnchor({ agent, facetDigest: facetDigestOf(doc.facetHash), chainId: input.chainId, attestationRegistry: REGISTRY });
      entries.push({ suite: f.suite, akcsKeyId: f.akcsKeyId, document: doc, attestation: anchor.uid });
      facets[f.suite] = 'signed';
    }
    const issuer: EstateIssuerV1 = { type: 'ap.estate-issuer.v1', statusMode: input.statusMode ?? input.declared?.statusMode ?? 'bootstrap', agent, chainId: input.chainId, attestationRegistry: REGISTRY.toLowerCase() as Address, facets: entries };
    for (const l of await facetLiveness(issuer, { client: pc as never, signatures, nowMs: Date.now() })) {
      const suite = input.facets.find((f) => f.facet.keyId === l.keyId)?.suite;
      if (suite && l.live) facets[suite] = 'anchored';
    }
    return { agentTyped: typeId === AGENT_TYPE_ID.service, registered, facets, issuer };
  }

  let st = await read();
  log(`issuer agent:  ${agent} — ${st.agentTyped ? 'a service' : 'not typed yet'}`);
  for (const f of input.facets) log(`  facet ${f.facet.keyId}: ${st.facets[f.suite]}`);
  if (!input.run) return st;
  if (!input.custodian || !input.relayer) throw new Error('issuerOnChain: a run needs the vault custodian and the vault relayer');
  const send = userOpSender({
    client: new AgentAccountClient({ pollingIntervalMs: CHAIN_POLL_MS, rpcUrl: input.rpcUrl, chainId: input.chainId, entryPoint: addr(DEP.entryPoint, 'entryPoint'), factory: addr(DEP.agentAccountFactory, 'agentAccountFactory') }),
    rpcUrl: input.rpcUrl, chainId: input.chainId, entryPoint: addr(DEP.entryPoint, 'entryPoint'), paymaster: addr(DEP.smartAgentPaymaster, 'smartAgentPaymaster'),
    custodian: input.custodian, relayer: input.relayer, log,
  });

  if (!st.agentTyped) {
    // The typed setters are onlyRegistered, so each call goes alone, in order.
    const calls = buildDeclareAgentTypeCalls({ profileResolver: PROFILE_RESOLVER, agent, agentType: 'service', serviceRole: 'connect', registered: st.registered, displayName: `${input.estate} connect service` });
    for (const [i, c] of calls.entries()) await send(agent, { to: c.to as Address, value: c.value ?? 0n, data: c.data as Hex }, `declare the issuer a service (${i + 1}/${calls.length})`);
  }
  for (const f of input.facets) {
    if (!docs.get(f.suite)) {
      const facetHash = await computeFacetHash(f.facet);
      const digest = facetDigestOf(facetHash);
      const signature = await input.custodian.signMessage({ message: { raw: digest } });
      if (!(await signatures.verifyHash({ address: agent, hash: digest, signature }))) throw new Error(`the issuer agent ${agent} does not accept its custodian's signature over ${f.facet.keyId} — is vault-custody done?`);
      docs.set(f.suite, { facet: f.facet, facetHash, signature });
      log(`  facet ${f.facet.keyId}: signed by the issuer agent`);
    }
  }
  st = await read();
  for (const f of input.facets) {
    if (st.facets[f.suite] === 'anchored') continue;
    const doc = docs.get(f.suite)!;
    const anchor = facetAnchor({ agent, facetDigest: facetDigestOf(doc.facetHash), chainId: input.chainId, attestationRegistry: REGISTRY });
    // The association is the issuer's own statement: signed by it (REG-8: the digest names the status list too), sent by it.
    const issuerSignature = await input.custodian.signMessage({ message: { raw: anchor.digest } });
    const req = { ...anchor.fields, issuerSignature, salt: anchor.salt };
    await pc.simulateContract({ address: REGISTRY, abi: ATTESTATION_ASSERT_ABI, functionName: 'assertAssociation', args: [req], account: agent });
    await send(agent, { to: REGISTRY, data: encodeFunctionData({ abi: ATTESTATION_ASSERT_ABI, functionName: 'assertAssociation', args: [req] }) }, `anchor ${f.facet.keyId} (${anchor.uid})`);
  }
  // The check: read again, and every facet must be live.
  st = await read();
  const left = input.facets.filter((f) => st.facets[f.suite] !== 'anchored');
  if (!st.agentTyped || left.length) throw new Error(`after the run the chain still disagrees: ${[...(st.agentTyped ? [] : ['the issuer is not typed a service']), ...left.map((f) => `${f.facet.keyId} is ${st.facets[f.suite]}`)].join('; ')}`);
  return st;
}
