// THE TOWN AN ESTATE IS BUILT IN — read from towns/<town>.json beside this file.
//
// The builder knows nothing about faithnet.town in its code: the chain, the gateway, the naming service, the key
// custody, the sibling estate it copies and the town's own accounts all come from the profile. A second town is a
// second profile (and, in ap-town, a second manifest), not a fork of the builder.

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyMessage } from 'viem';
import { parseFederationBlock, type FederationBlock } from './federation.mts';
import { paymasterServiceForDeployment } from '../estate-shape.mts';

export interface TownProfile {
  town: string;
  displayName: string;
  manifest: string;
  chain: { id: number; name: string; gateway: string };
  site: string;
  townOrigin: string;
  naming: string;
  namingGate: { relayerHome: string };
  discoveryA2a: string;
  estateNameRoot: string;
  nameRoots: string[];
  hosted: { cloudflareAccount: string; workersSubdomain: string; repo: string; townWorkerEnv: string; emailFrom?: string };
  sibling: {
    env: string;
    declaration: string;
    workers: Record<string, 'runtime' | 'vault' | 'edge' | 'homeMcp' | 'approval'>;
    hostMap: Record<string, 'home' | 'runtime' | 'vault' | 'edge' | 'homeMcp'>;
    estateHosts: string[];
    onlyPattern: string;
    ownWorkerPattern: string;
    townWorkerPattern: string;
    townMentions: string;
  };
  kms: {
    resourceGroup: string; vm: string; config: string; envFile: string; issuer: string; kid: string; audience: string;
    signingKey: string; tokenTtlSecs: number; runtimeSigningPurposes: string;
    /** The key service's caller-policy signer (faithkms `akcs operator policy-signer`): the address a statement's
     *  `key-service-declaration` must be signed by. Empty until the operator pins it. */
    policySigner?: string;
    /** The CVM has no way out by design; creating a tenant or key unseals, which must reach the attestation service.
     *  The build opens a NAT gateway on this subnet for that, and removes it again (kms.mts withEgress). */
    egress?: { vnet: string; subnet: string; location: string; probe: string };
  };
  chainGateway: { dir: string; env: string };
  /**
   * A TOWN THAT PUBLISHES A DESCRIPTOR (ap-town /.well-known/ap-town.json) carries these, and the build then needs
   * nothing of it committed anywhere: its contracts come from `deployment` (generation 5), its estate list is written
   * to `registry`, and an estate's chain token goes straight into the gateway's token store `gatewayTokensKv`.
   */
  deployment?: Record<string, unknown>;
  registry?: string;
  gatewayTokensKv?: string;
  descriptor?: { url: string; signer: string; epoch: string; sha256: string };
  /** The town has joined the federation's coin (APrim, spec 460): the addresses its estates pay federation services
   *  with, and where the federation lists the estates it approved. Absent: not joined — the `federation` step skips. */
  federation?: FederationBlock;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const TOWN_RE = /^[a-z][a-z0-9-]{1,30}$/;

/** The profile for `town` (default: the TOWN env var, else faithchain). A build whose town came from a descriptor
 *  wrote its profile once (resolveTown) and every script it runs reads that same file. */
export function loadTown(town = process.env.TOWN || 'faithchain'): TownProfile {
  if (process.env.TOWN_PROFILE_FILE) return JSON.parse(readFileSync(process.env.TOWN_PROFILE_FILE, 'utf8')) as TownProfile;
  if (!TOWN_RE.test(town)) throw new Error(`"${town}" is not a town name`);
  const p = JSON.parse(readFileSync(join(HERE, 'towns', `${town}.json`), 'utf8')) as TownProfile;
  if (p.town !== town) throw new Error(`towns/${town}.json says it is ${p.town}`);
  return p;
}

// ── a town from its descriptor ───────────────────────────────────────────────────────────────────────────────

/** JSON with every object's keys sorted: the bytes a town descriptor's signature covers (AP Studio's `canonical`). */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return '{' + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canonical(o[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

/** agenticprimitives' deployment epoch for a generation-5 record (spec 311; contracts/deployment-epoch). */
export function deploymentEpoch(d: Record<string, unknown>): string {
  if (Number(d.contractsGeneration) !== 5) throw new Error('the town\'s contracts are not generation 5');
  const parts = [d.chainId, ...['agentAccountFactory', 'agentAccountImplementation', 'delegationManager', 'universalSignatureValidator'].map((k) => String(d[k]).toLowerCase())];
  return 'ep_' + createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
}

interface SignedDescriptor {
  descriptor: {
    type: string; town: string; name: string;
    chain: { id: number; generation: number; gateway: string; deploymentEpoch: string; deployment: Record<string, unknown> };
    services: { agent: string; naming: string; registry: string; estates: string; site?: string };
    names: { roots: string[]; estateRoot: string };
    hosting?: { cloudflareAccount: string; workersSubdomain: string; gatewayTokensKv?: string };
    keyCustody?: { model: string; issuer: string; audience?: string };
    /** Present once the town has joined the federation coin (federation.mts says the shape). Signed like the rest. */
    federation?: unknown;
  };
  signature: `0x${string}`;
  signer: `0x${string}`;
}

/**
 * The profile of a town that publishes a descriptor, CHECKED: the signature recovers to its signer (and to
 * `expectSigner` when the request pins one), the contracts are generation 5 on the descriptor's own chain, and the
 * epoch is the one the record derives. What a descriptor does not say — the estate a new one is stamped from, the
 * shared key custody — is the builder's own and comes from `template`.
 */
export async function townFromDescriptor(signed: SignedDescriptor, o: { url: string; template: TownProfile; expectSigner?: string }): Promise<TownProfile> {
  const d = signed?.descriptor;
  if (!d || d.type !== 'ap.town-descriptor.v1') throw new Error('not a town descriptor');
  if (!TOWN_RE.test(d.town)) throw new Error(`"${d.town}" is not a town name`);
  const ok = await verifyMessage({ address: signed.signer, message: canonical(d), signature: signed.signature }).catch(() => false);
  if (!ok) throw new Error(`the descriptor of ${d.town} is not signed by ${signed.signer}`);
  if (o.expectSigner && o.expectSigner.toLowerCase() !== signed.signer.toLowerCase()) throw new Error(`the descriptor of ${d.town} is signed by ${signed.signer}, not the town's ${o.expectSigner}`);
  const dep = d.chain.deployment;
  if (d.chain.generation !== 5 || Number(dep.contractsGeneration) !== 5) throw new Error(`${d.town}'s contracts are not generation 5`);
  if (Number(dep.chainId) !== d.chain.id) throw new Error(`${d.town}'s deployment record is for chain ${String(dep.chainId)}, not ${d.chain.id}`);
  if (deploymentEpoch(dep) !== d.chain.deploymentEpoch) throw new Error(`${d.town}'s deployment epoch does not match its record`);
  if (!d.hosting?.gatewayTokensKv) throw new Error(`${d.town}'s descriptor does not say where its chain gateway keeps tokens`);
  // A federation block is checked here, with the rest of the descriptor: one that is malformed stops the build.
  const federation = parseFederationBlock(d.federation);
  const t = o.template;
  // Every town's estates are tenants of the ONE shared key custody this builder operates: a town declaring another
  // is refused, rather than opening its tenants somewhere it did not ask for.
  if (d.keyCustody?.issuer !== t.kms.issuer) throw new Error(`${d.town}'s key custody is ${d.keyCustody?.issuer ?? 'not declared'}; this builder opens tenants in the shared one (${t.kms.issuer})`);
  return {
    town: d.town,
    displayName: d.name,
    manifest: '',
    chain: { id: d.chain.id, name: d.town, gateway: d.chain.gateway },
    site: d.services.site ?? t.site,
    townOrigin: d.services.agent,
    naming: d.services.naming,
    // No town relayer Home holds a naming clerk for a descriptor town yet: the gate is the governor's to approve.
    namingGate: { relayerHome: '' },
    discoveryA2a: d.services.registry,
    estateNameRoot: d.names.estateRoot,
    nameRoots: d.names.roots,
    hosted: { cloudflareAccount: d.hosting.cloudflareAccount, workersSubdomain: d.hosting.workersSubdomain, repo: t.hosted.repo, townWorkerEnv: '', ...(t.hosted.emailFrom ? { emailFrom: t.hosted.emailFrom } : {}) },
    sibling: t.sibling,
    kms: t.kms,
    chainGateway: t.chainGateway,
    deployment: dep,
    registry: d.services.estates,
    gatewayTokensKv: d.hosting.gatewayTokensKv,
    descriptor: { url: o.url, signer: signed.signer, epoch: d.chain.deploymentEpoch, sha256: createHash('sha256').update(canonical(d)).digest('hex') },
    ...(federation ? { federation } : {}),
  };
}

/**
 * The profile of a descriptor town from a SAVED signed descriptor (the JSON its `/.well-known/ap-town.json` served),
 * for a script that runs outside the one-click build. A descriptor town has no file under `towns/`, so `loadTown()`
 * fails for it; this runs the same checks as `resolveTown()` (`townFromDescriptor`, with the same template) and
 * returns the same profile. It reads one file and nothing else: no network, no environment change, no file written.
 * `url` is where the descriptor was fetched from, when the caller knows it; otherwise the file's own URL is recorded.
 */
export async function townFromDescriptorFile(path: string, o: { expectSigner?: string; url?: string } = {}): Promise<TownProfile> {
  let signed: SignedDescriptor;
  try { signed = JSON.parse(readFileSync(path, 'utf8')) as SignedDescriptor; }
  catch (e) { throw new Error(`no signed town descriptor could be read from ${path}: ${e instanceof Error ? e.message : String(e)}`); }
  // The template is the builder's own town file, read directly: TOWN_PROFILE_FILE may name this very town's profile.
  const template = JSON.parse(readFileSync(join(HERE, 'towns', 'faithchain.json'), 'utf8')) as TownProfile;
  return townFromDescriptor(signed, { url: o.url ?? pathToFileURL(resolve(path)).href, template, ...(o.expectSigner ? { expectSigner: o.expectSigner } : {}) });
}

/**
 * The town this build is for. With TOWN_DESCRIPTOR_URL, the town is fetched and checked once, and its profile and
 * deployment record are written to files every script the build runs reads (TOWN_PROFILE_FILE, DEPLOYMENT_FILE),
 * with CHAIN_ID and CHAIN_GATEWAY_URL beside them. Without it, the profile file in towns/ as before.
 */
export async function resolveTown(): Promise<TownProfile> {
  const url = process.env.TOWN_DESCRIPTOR_URL;
  if (!url) return loadTown();
  if (!/^https:\/\//.test(url)) throw new Error('TOWN_DESCRIPTOR_URL must be https');
  const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`the town's descriptor did not answer (${r.status}): ${url}`);
  const p = await townFromDescriptor(await r.json() as SignedDescriptor, { url, template: loadTown('faithchain'), expectSigner: process.env.TOWN_DESCRIPTOR_SIGNER });
  const dir = mkdtempSync(join(tmpdir(), `town-${p.town}-`));
  const profileFile = join(dir, 'profile.json');
  const deploymentFile = join(dir, 'deployment.json');
  writeFileSync(profileFile, JSON.stringify(p));
  writeFileSync(deploymentFile, JSON.stringify(p.deployment));
  Object.assign(process.env, { TOWN: p.town, TOWN_PROFILE_FILE: profileFile, DEPLOYMENT_FILE: deploymentFile, DEPLOYMENT: p.town, CHAIN_ID: String(p.chain.id), CHAIN_GATEWAY_URL: p.chain.gateway });
  // The town's paymaster service, from its signed record: every script this build runs (and the estate's runtime, via
  // its vars) asks the town's gateway for paymaster signatures exactly when the record has a verifying signer. Set or
  // removed here, never inherited from the operator's shell: the town says it (@ap-home/shared/paymaster-service).
  const pm = paymasterServiceForDeployment(p.deployment ?? {});
  if (pm) process.env.PAYMASTER_SERVICE = pm; else delete process.env.PAYMASTER_SERVICE;
  // The build's environment holds the BUILDER'S OWN town's chain keys: its RPC token, its naming clerk and its naming
  // root's owner. None of them is this town's, and a script handed one would sign or send on the wrong chain (the RPC
  // token is faithchain's gateway). Gone, so those steps leave an operator note for this town's own keys instead.
  for (const k of ['TOWN_RPC_URL', 'NAMING_CLERK_PRIVATE_KEY', 'ESTATE_ROOT_OWNER_KEY']) delete process.env[k];
  return p;
}
