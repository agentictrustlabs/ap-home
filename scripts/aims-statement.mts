// THE ESTATE'S AIMS CONFORMANCE STATEMENT — generated, never hand-written (spec 450 §10; aims-w2 H13).
//
// Every input is a sourced, attested fact from the producer the generator requires (registry-kit/conformance):
//   estate · retentionPolicy · personaSigning · the five declared absences  ← the estate declaration (output digest)
//   standards                                                              ← the pinned standards lock (output digest)
//   governance.{executor, timelockSeats, guardianVeto, privilegedRoles}    ← the pinned deployment record (output digest)
//   governance.timelock                                                    ← the chain (getMinDelay, re-readable at a block)
//   operationalKeys                                                        ← the pinned deployment record (output digest)
//   keyService (unless declared absent)                                    ← the key service's signed caller policy
//                                                                            (faithkms GET /v1/policy via the runtime's
//                                                                            /key-service/policy; JWS by the PINNED signer)
//   requirements.M1…M17                                                    ← a live-gates report (output digest), or
//                                                                            lastGreen null for every row when none is given
//   missingAdapters                                                        ← the adapter census (verify-aims-adapter-census,
//                                                                            output digest) when green, fresh and about this
//                                                                            estate; else the declaration's absence
// The generator is Ring 0's; this file only gathers facts and checks attestations. It never supplies a clearing value
// the producer did not state, and it has ONE mechanism per input: no RPC ⇒ it refuses (the timelock delay is not in the
// record and is never assumed).
//
//   AIMS_RPC_URL=https://a2a.faithnet.ai/rpc npx tsx scripts/aims-statement.mts --estate faithnet [--gates live-gates-report.json] [--census aims-adapter-census.json] [--out f.json]
//
// The output is UNSIGNED: signing needs the registry agent's `statement`-scope ClientKeyBindingV1 and its key-service
// P-256 key (signAimsConformanceStatementEs256), which is a custodian ceremony this script does not perform.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import {
  generateAimsConformanceStatement, notAvailableFact, aimsChainReadResultDigest, AIMS_FACT_MAX_AGE_MS,
  type AimsStatementInputsV1, type AimsFactSubjectV1, type AimsFactSourceV1, type AimsFactSourceKind, type SourcedFactV1,
  type AimsConformanceStatementV1, type AimsRequirementId,
} from '@agenticprimitives/registry-kit/conformance';
import { verifyCallerPolicyJws, keyServiceValue, readKeyPolicy, type KeyPolicyEnvelope } from './lib/key-service-policy.mts';
import { censusUnusable, type AdapterCensusReportV1 } from './lib/aims-adapter-census.mts';
import { runtimeOf } from './lib/estate-hosts.mts';
import { deploymentRecord, deriveHomeVars, AIMS_ABSENT_INPUTS, AIMS_DEFAULT_ABSENCES, aimsDeclarationFindings, demoSettingFindings, runtimeSettingFindings, type EstateDeclaration } from './estate-shape.mts';

export const STANDARDS_LOCK_FILE = 'node_modules/@agenticprimitives/registry-kit/dist/standards-lock.json';
export const REQUIREMENTS_FILE = 'scripts/aims-requirements.json';
export const DEFAULT_RETENTION_DAYS = 30;
// Estate branches may still carry the pre-ADR-0064 default. Only that exact explanation is superseded.
const LEGACY_CONTRACT_ABSENCE = 'no audit-ledger producer exists in this repository; the deployed contract generation has no external audit (audit 2026-12-02 CR-6, accepted on development estates)';
/** `getMinDelay()` on an OpenZeppelin TimelockController. */
export const GET_MIN_DELAY = '0xf27a0c92';

export interface ChainReader {
  /** The latest block's number (DECIMAL string, as an attestation carries it) and hash. */
  head(): Promise<{ number: string; hash: string }>;
  /** The block at a number (its hash), for a verifier re-reading. */
  blockHash(number: string): Promise<string>;
  call(to: string, data: string, block: string): Promise<string>;
}

export function rpcChainReader(url: string): ChainReader {
  let id = 0;
  const rpc = async (method: string, params: unknown[]): Promise<unknown> => {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const b = (await r.json()) as { result?: unknown; error?: { message?: string } };
    if (b.error || b.result === undefined) throw new Error(`${method} at the chain: ${b.error?.message ?? `status ${r.status}`}`);
    return b.result;
  };
  const hex = (n: string) => `0x${BigInt(n).toString(16)}`;
  return {
    async head() { const b = (await rpc('eth_getBlockByNumber', ['latest', false])) as { number: string; hash: string }; return { number: BigInt(b.number).toString(10), hash: b.hash }; },
    async blockHash(n) { return ((await rpc('eth_getBlockByNumber', [hex(n), false])) as { hash: string }).hash; },
    async call(to, data, block) { return String(await rpc('eth_call', [{ to, data }, hex(block)])); },
  };
}

export const fileDigest = (root: string, ref: string): `sha256:${string}` => `sha256:${createHash('sha256').update(readFileSync(resolve(root, ref.split('#')[0]))).digest('hex')}`;

type Deployment = Record<string, unknown>;
const lower = (a: unknown) => String(a ?? '').toLowerCase();

export interface GatherOptions {
  root: string;
  declarationFile: string;
  now: string;
  chain: ChainReader | null;
  /** A live-gates report (`live-gates-report.json`), relative to root. */
  gatesReport?: string;
  /** For tests: the deployment record to read instead of the pinned one (a path relative to root). */
  deploymentFile?: string;
  /** The key service's signed caller policy (the runtime's `/key-service/policy` answer) and where it was read. Required
   *  unless the declaration declares `aims.absent.keyService`; refused if it does (one mechanism per input). */
  keyPolicy?: { envelope: KeyPolicyEnvelope; ref: string };
  /** The key service's policy signer, pinned (town profile `kms.policySigner`). */
  policySigner?: string;
  /** The adapter census `verify-aims-adapter-census.mts` wrote (relative to root): the `missingAdapters` fact's producer. */
  census?: string;
  /** Where a census that cannot be used says why (it then stays the declaration's absence). */
  note?: (line: string) => void;
}

/** Gather every input as a sourced, attested fact. Throws (never guesses) when a producer is missing. */
export async function gatherAimsInputs(o: GatherOptions): Promise<{ inputs: AimsStatementInputsV1; subject: AimsFactSubjectV1 }> {
  const d = JSON.parse(readFileSync(join(o.root, o.declarationFile), 'utf8')) as EstateDeclaration;
  // A declaration the shape check fails makes no statement: what it would say is not what the estate is (a production
  // declaration with personas on is derived OFF, so a statement read from it would clear a condition the file contradicts).
  const findings = [...demoSettingFindings(d), ...runtimeSettingFindings(d), ...aimsDeclarationFindings(d)];
  if (findings.length) throw new Error(`${o.declarationFile}: ${findings.map((f) => `${f.what} ${f.detail}`).join('; ')}`);
  const registry = d.agents?.registry;
  if (!registry) throw new Error(`${d.id} declares no agents.registry — a statement has no subject and no signer without one (no statement is generated about another agent)`);
  const depFile = o.deploymentFile ?? deploymentRecord(d).file;
  const dep = JSON.parse(readFileSync(resolve(o.root, depFile), 'utf8')) as Deployment;
  const chainId = Number(dep.chainId);
  const generation = String(dep.contractsGeneration ?? '');
  if (!Number.isInteger(chainId) || !generation) throw new Error(`${depFile} names no chainId / contractsGeneration`);
  // The subject's estate is the registry agent's CAIP-10 (the statement is ABOUT that agent); the declaration's id names the file.
  const subject: AimsFactSubjectV1 = { estate: `eip155:${chainId}:${registry}`, chainId, deployment: `${d.deployment ?? d.town}-generation-${generation}` };

  const fileSource = (kind: AimsFactSourceKind, ref: string, producedBy: string): AimsFactSourceV1 =>
    ({ kind, ref, producedBy, at: o.now, attestation: { kind: 'output-digest', outputDigest: fileDigest(o.root, ref) } });
  const decl = (producedBy: string) => fileSource('estate-declaration', o.declarationFile, producedBy);
  const manifest = (producedBy: string) => fileSource('deployment-manifest', depFile, producedBy);
  const fact = <T,>(value: T, source: AimsFactSourceV1): SourcedFactV1<T> => ({ value, subject, source });

  // ── the declaration ────────────────────────────────────────────────────────────────────────────────────────────
  const home = deriveHomeVars(d);
  const vaultDays = d.auditArchive?.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const retention = `vault audit_events: ${vaultDays} days online, then archived to R2 ${d.auditArchive?.bucket ?? '(no bucket declared)'} (locked, verified by read-back before prune); runtime audit chain: ${DEFAULT_RETENTION_DAYS} days online, then archived to R2 ${d.runtimeAuditArchive?.bucket ?? '(no bucket declared)'}; archives are not pruned`;
  const absent = d.aims?.absent ?? {};
  const absence = (k: (typeof AIMS_ABSENT_INPUTS)[number]) => {
    const why = absent[k];
    if (!why) throw new Error(`${d.id}: ${k} has no producer in this repository and the declaration does not declare it absent (aims.absent.${k})`);
    // Keep the original declaration digest and the missing-evidence blocker, including for older estates.
    const legacy = k === 'contracts' && why === LEGACY_CONTRACT_ABSENCE;
    const reason = legacy ? AIMS_DEFAULT_ABSENCES.contracts : why;
    return notAvailableFact({ reason, subject, source: decl(legacy ? 'estate-declaration aims.absent (ADR-0064 explanation)' : 'estate-declaration aims.absent') });
  };

  // ── the key service: its own signed caller policy, or a declared absence — never both, never neither ─────────────
  const keyServiceFact = async () => {
    if (absent.keyService) {
      if (o.keyPolicy) throw new Error(`${d.id}: declares aims.absent.keyService AND a key-service policy was given — one mechanism per input (remove the absence once the policy is read)`);
      return absence('keyService');
    }
    if (!o.keyPolicy) throw new Error(`${d.id}: keyService is not declared absent, so the key service's signed caller policy is required (--key-policy <runtime>/key-service/policy)`);
    const policy = await verifyCallerPolicyJws(o.keyPolicy.envelope.jws, o.policySigner ?? '');
    const tenant = d.kmsTenant ?? d.id;
    if (policy.tenantId !== tenant) throw new Error(`the key-service policy is for tenant ${policy.tenantId}, not ${d.id}'s ${tenant}`);
    return fact(keyServiceValue(policy), {
      kind: 'key-service-declaration', ref: `${o.keyPolicy.ref}#${tenant}`, producedBy: 'faithkms GET /v1/policy (akcs.caller-policy.v1)', at: new Date(Date.parse(policy.issuedAt)).toISOString(),
      attestation: { kind: 'signature', signer: o.policySigner!, jws: o.keyPolicy.envelope.jws },
    });
  };

  // ── the standards lock ─────────────────────────────────────────────────────────────────────────────────────────
  const lock = JSON.parse(readFileSync(join(o.root, STANDARDS_LOCK_FILE), 'utf8'));

  // ── governance and operational keys, from the deployment record ────────────────────────────────────────────────
  // An address equal to the record's `deployer` (the broadcaster that deployed the generation) is a one-key EOA. The
  // record names no multisig; a holder that is not the deployer and is not classified by a read is `contract` — never a
  // `multisig` (nothing here recognised its code), which can only fail a check, never clear one.
  const deployer = lower(dep.deployer);
  const kindOf = (a: unknown) => (lower(a) === deployer ? 'eoa' as const : 'contract' as const);
  const executors = (dep.timelockExecutors as string[] | undefined) ?? [];
  const proposers = (dep.timelockProposers as string[] | undefined) ?? [];
  const execAddr = executors[0] ?? '';
  const timelockAddr = String(dep.timelockController ?? '');
  const seats = [
    ...proposers.map((a) => ({ role: 'proposer' as const, address: a, kind: kindOf(a) })),
    ...executors.map((a) => ({ role: 'executor' as const, address: a, kind: kindOf(a) })),
    // OpenZeppelin's TimelockController grants CANCELLER_ROLE to every proposer.
    ...proposers.map((a) => ({ role: 'canceller' as const, address: a, kind: kindOf(a) })),
    ...(dep.timelockAdmin ? [{ role: 'admin' as const, address: String(dep.timelockAdmin), kind: kindOf(dep.timelockAdmin) }] : []),
  ];
  const guardian = String(dep.governanceGuardian ?? '');
  const holderKeys = ['bundlerSigner', 'sessionIssuer', 'verifyingSigner'] as const;
  const opKeys = holderKeys.filter((k) => typeof dep[k] === 'string').map((k) => ({ role: k === 'verifyingSigner' ? 'paymaster.verifyingSigner' : `factory.${k}`, holder: String(dep[k]) }));

  // ── the timelock, read from the chain at a block ───────────────────────────────────────────────────────────────
  if (!o.chain) throw new Error('governance.timelock needs a chain read (the record carries no delay): set AIMS_RPC_URL to the chain\'s RPC');
  if (!/^0x[0-9a-fA-F]{40}$/.test(timelockAddr)) throw new Error(`${depFile} names no timelockController`);
  const head = await o.chain.head();
  const raw = await o.chain.call(timelockAddr, GET_MIN_DELAY, head.number);
  const timelockFact = fact({ present: true, address: timelockAddr, delaySeconds: Number(BigInt(raw)) }, {
    kind: 'chain-read', ref: `eip155:${chainId}:${timelockAddr}#getMinDelay`, producedBy: 'aims-statement eth_call', at: o.now,
    attestation: { kind: 'chain-read', chainId, blockNumber: head.number, blockHash: head.hash, read: { to: timelockAddr, data: GET_MIN_DELAY }, resultDigest: aimsChainReadResultDigest(raw) },
  });

  // ── requirement rows ───────────────────────────────────────────────────────────────────────────────────────────
  const map = JSON.parse(readFileSync(join(o.root, REQUIREMENTS_FILE), 'utf8')) as { requirements: Record<string, { mechanism: string; gate: string | null; described: boolean; implemented: boolean; enforcedAtBoundary: boolean }> };
  const report = o.gatesReport ? (JSON.parse(readFileSync(join(o.root, o.gatesReport), 'utf8')) as { at: string; home: string; results: Array<{ id: string; ok: boolean }> }) : null;
  const reportAge = report ? Date.parse(o.now) - Date.parse(report.at) : Infinity;
  const reportFresh = report !== null && reportAge >= 0 && reportAge <= AIMS_FACT_MAX_AGE_MS.gate;
  const requirements = Object.entries(map.requirements).map(([id, r]) => {
    const green = reportFresh && r.gate !== null && report!.results.some((x) => x.id === r.gate && x.ok);
    const ref = report ? `${o.gatesReport}#${r.gate ?? 'no-gate'}` : `${REQUIREMENTS_FILE}#${id}`;
    return fact({
      id: id as AimsRequirementId, mechanism: r.mechanism, gate: r.gate ?? 'none', lastGreen: green ? report!.at : null,
      described: r.described, implemented: r.implemented, enforcedAtBoundary: r.enforcedAtBoundary, independentlyVerified: false,
    }, {
      kind: 'gate', ref, at: report && reportFresh ? report.at : o.now, attestation: { kind: 'output-digest', outputDigest: fileDigest(o.root, ref) },
      producedBy: report ? (reportFresh ? 'live-gates runner report' : `live-gates runner report older than ${AIMS_FACT_MAX_AGE_MS.gate / 86_400_000} days: no green counts`) : 'no gate report supplied: lastGreen is null',
    });
  });

  // ── the adapter census (spec 450 §2 condition 6) ───────────────────────────────────────────────────────────────
  // Its producer is the gate: a GREEN run, fresh by the gate bound, about this estate's runtime. Anything else leaves the
  // declaration's absence standing (the blocker holds) and says why — a red or stale census never clears, and is never
  // read as an empty list.
  const censusFact = (): SourcedFactV1<{ capabilities: string[] }> | null => {
    if (!o.census) return null;
    let c: AdapterCensusReportV1 | null = null;
    try { c = JSON.parse(readFileSync(join(o.root, o.census), 'utf8')) as AdapterCensusReportV1; } catch (e) { o.note?.(`census ${o.census}: unreadable (${e instanceof Error ? e.message : String(e)}) — the declared absence stands`); return null; }
    const why = censusUnusable(c, { estate: d.id, runtime: runtimeOf(d), now: o.now, maxAgeMs: AIMS_FACT_MAX_AGE_MS.gate });
    if (why) { o.note?.(`census ${o.census}: ${why} — the declared absence stands`); return null; }
    return fact({ capabilities: [...c!.missingAdapters] }, {
      kind: 'gate', ref: o.census, producedBy: 'verify-aims-adapter-census (green)', at: c!.at,
      attestation: { kind: 'output-digest', outputDigest: fileDigest(o.root, o.census) },
    });
  };

  const inputs: AimsStatementInputsV1 = {
    estate: fact(`eip155:${chainId}:${registry}`, decl('estate-declaration agents.registry')),
    standards: fact(lock, fileSource('standards-lock', STANDARDS_LOCK_FILE, '@agenticprimitives/registry-kit standards-lock.json (pinned)')),
    retentionPolicy: fact(retention, decl('estate-declaration auditArchive + runtimeAuditArchive')),
    personaSigning: fact({ demoPersonasEnabled: home.DEMO_PERSONAS_ENABLED === 'true', demoPersonaSystemSigning: home.DEMO_PERSONA_SYSTEM_SIGNING === 'true' }, decl('estate-shape deriveHomeVars')),
    governance: {
      executor: fact({ address: execAddr, kind: kindOf(execAddr), threshold: 1, signers: execAddr ? [execAddr] : [] }, manifest('deployment record timelockExecutors')),
      timelock: timelockFact,
      timelockSeats: fact(seats, manifest('deployment record timelockProposers/Executors/Admin')),
      guardianVeto: fact(guardian ? { present: true, address: guardian, kind: kindOf(guardian), threshold: 1, signers: [guardian] } : { present: false }, manifest('deployment record governanceGuardian')),
      privilegedRoles: fact({
        deployer: String(dep.deployer ?? ''),
        roles: dep.timelockAdmin ? [{ role: 'TimelockController.DEFAULT_ADMIN_ROLE', contract: timelockAddr, holder: String(dep.timelockAdmin), kind: 'governance' as const }] : [],
        postDeployVerification: null,
      }, manifest('deployment record (no post-deploy verification recorded)')),
    },
    // A record that does not say the paymaster is out of dev mode has not said it: only an explicit `false` (read from the
    // chain by whoever wrote the record) clears it. Absent is dev mode, never a clearing value the producer did not state.
    operationalKeys: fact({ deployer: String(dep.deployer ?? ''), keys: opKeys, paymasterDevMode: dep.paymasterDevMode !== false }, manifest('deployment record paymasterDevMode')),
    keyService: await keyServiceFact(),
    contracts: absence('contracts'),
    durableResume: absence('durableResume'),
    missingAdapters: censusFact() ?? absence('missingAdapters'),
    httpSignatureProfile: absence('httpSignatureProfile'),
    requirements,
  };
  return { inputs, subject };
}

/**
 * Where the key service's signed caller policy comes from, for a generator or a verifier: `explicit` (a URL or a file),
 * else — when the declaration does NOT declare `aims.absent.keyService` — the estate runtime's `/key-service/policy`
 * (`runtime`, or the declaration's `hosts.runtime`). The signer is the pinned one: `AIMS_KEY_POLICY_SIGNER`, else the
 * town profile's `kms.policySigner`. A declared absence reads nothing (one mechanism per input).
 */
export async function keyPolicyOptions(o: {
  declaration: Pick<EstateDeclaration, 'aims' | 'hosts'>;
  explicit?: string;
  runtime?: string;
  read?: (where: string) => Promise<KeyPolicyEnvelope>;
  pinned?: string;
}): Promise<Pick<GatherOptions, 'keyPolicy' | 'policySigner'>> {
  const runtime = (o.runtime ?? o.declaration.hosts?.runtime ?? '').replace(/\/+$/, '');
  const where = o.explicit ?? (o.declaration.aims?.absent?.keyService ? undefined : runtime ? `${runtime}/key-service/policy` : undefined);
  const read = o.read ?? ((w: string) => readKeyPolicy(w, (p) => readFileSync(resolve(p), 'utf8')));
  const policySigner = o.pinned ?? (process.env.AIMS_KEY_POLICY_SIGNER || (await import('./estate-oneclick/town.mts')).loadTown().kms.policySigner || undefined);
  return {
    ...(where ? { keyPolicy: { envelope: await read(where), ref: where } } : {}),
    ...(policySigner ? { policySigner } : {}),
  };
}

/** Check a fact's attestation the way a verifier with the repository and an RPC would. `policySigner`: the key service's
 *  pinned policy signer — a `signature` attestation is accepted only from it, only on a key-service declaration, and only
 *  when the value is exactly what its signed payload derives. */
export function attestationVerifier(root: string, chain: ChainReader | null, policySigner?: string) {
  return async (f: { name?: string; value?: unknown; source: AimsFactSourceV1 }): Promise<boolean> => {
    const a = f.source.attestation;
    if (a.kind === 'output-digest') { try { return fileDigest(root, f.source.ref) === a.outputDigest; } catch { return false; } }
    if (a.kind === 'chain-read') {
      if (!chain) return false;
      if ((await chain.blockHash(a.blockNumber)) !== a.blockHash) return false;
      return aimsChainReadResultDigest(await chain.call(a.read.to, a.read.data, a.blockNumber)) === a.resultDigest;
    }
    if (a.kind === 'signature' && f.source.kind === 'key-service-declaration' && policySigner && a.signer.toLowerCase() === policySigner.toLowerCase()) {
      try {
        const v = keyServiceValue(await verifyCallerPolicyJws(a.jws, policySigner));
        const got = f.value as Record<string, unknown> | undefined;
        return !!got && got.signsRawDigestForRoleKeys === v.signsRawDigestForRoleKeys && got.signsEip7702AuthorizationForRoleKeys === v.signsEip7702AuthorizationForRoleKeys;
      } catch { return false; }
    }
    return false; // any other signature attestation needs a declared producer key; none is declared here
  };
}

export async function generateEstateStatement(o: GatherOptions): Promise<AimsConformanceStatementV1> {
  const { inputs, subject } = await gatherAimsInputs(o);
  return generateAimsConformanceStatement(inputs, { subject, now: o.now, verifyAttestation: attestationVerifier(o.root, o.chain, o.policySigner) });
}

// ── CLI ────────────────────────────────────────────────────────────────────────────────────────────────────────────
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const flag = (n: string) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : undefined);
  const estate = flag('estate');
  if (!estate) { console.error('usage: aims-statement.mts --estate <id> [--gates live-gates-report.json] [--key-policy <url|file>] [--census aims-adapter-census.json] [--out file]   (AIMS_RPC_URL required)'); process.exit(2); }
  const rpc = process.env.AIMS_RPC_URL;
  const root = resolve(new URL('..', import.meta.url).pathname);
  // A town that publishes its own descriptor (TOWN_DESCRIPTOR_URL): its deployment record is the one its signature
  // covers (DEPLOYMENT_FILE), as verify-aims-statement and the build read it — not the published package's.
  if (process.env.TOWN_DESCRIPTOR_URL) await (await import('./estate-oneclick/town.mts')).resolveTown();
  try {
    // The key service's caller policy: --key-policy, else (when the declaration does not declare it absent) the estate
    // runtime's /key-service/policy. Its signer is the town's pinned policy signer (AIMS_KEY_POLICY_SIGNER overrides).
    const decl = JSON.parse(readFileSync(join(root, `estates/${estate}.estate.json`), 'utf8')) as EstateDeclaration;
    const kp = await keyPolicyOptions({ declaration: decl, explicit: flag('key-policy') });
    const s = await generateEstateStatement({ root, declarationFile: `estates/${estate}.estate.json`, now: new Date().toISOString(), chain: rpc ? rpcChainReader(rpc) : null, gatesReport: flag('gates'), census: flag('census'), note: (l) => console.log(`  · ${l}`), ...kp });
    const out = flag('out');
    if (out) writeFileSync(out, JSON.stringify(s, null, 2));
    console.log(`${s.estate} · ${s.subject.deployment} · claimable ${s.claimable}`);
    for (const b of s.blockedBy) console.log(`  ✗ ${b}: ${(s.blockedDetail[b] ?? []).join(' · ').slice(0, 300)}`);
    console.log(`  rows demonstrated: ${s.rows.filter((r) => r.assurance === 'demonstrated').map((r) => r.id).join(', ') || 'none'}`);
    if (out) console.log(`  written ${out} (UNSIGNED — signing is the registry agent's statement-scope key ceremony)`);
  } catch (e) { console.error(`no statement: ${e instanceof Error ? e.message : String(e)}`); process.exit(1); }
}
