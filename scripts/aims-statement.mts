// THE ESTATE'S AIMS CONFORMANCE STATEMENT — generated, never hand-written (spec 450 §10; aims-w2 H13).
//
// Every input is a sourced, attested fact from the producer the generator requires (registry-kit/conformance):
//   estate · retentionPolicy · personaSigning · the five declared absences  ← the estate declaration (output digest)
//   standards                                                              ← the pinned standards lock (output digest)
//   governance.{executor, timelockSeats, guardianVeto, privilegedRoles}    ← the pinned deployment record (output digest)
//   governance.timelock                                                    ← the chain (getMinDelay, re-readable at a block)
//   operationalKeys                                                        ← the pinned deployment record (output digest)
//   requirements.M1…M17                                                    ← a runner-signed gate report for this estate, or
//                                                                            lastGreen null for every row when none is given
// The generator is Ring 0's; this file only gathers facts and checks attestations. It never supplies a clearing value
// the producer did not state, and it has ONE mechanism per input: no RPC ⇒ it refuses (the timelock delay is not in the
// record and is never assumed).
//
//   AIMS_RPC_URL=https://a2a.faithnet.ai/rpc npx tsx scripts/aims-statement.mts --estate faithnet [--gates signed-gate-reports.json] [--out f.json]
//
// --gates takes {"reports":[{"signer":"<key id>","jws":"<signGateReport output>"}]}. Declare the
// public runner key under agentic.lock.json doctor.aimsConformance.signers with the gate producer kind.
// The output is UNSIGNED: signing needs the registry agent's `statement`-scope ClientKeyBindingV1 and its key-service
// P-256 key (signAimsConformanceStatementEs256), which is a custodian ceremony this script does not perform.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import {
  generateAimsConformanceStatement, notAvailableFact, aimsChainReadResultDigest, AIMS_FACT_MAX_AGE_MS, verifyGateReport,
  type GateReportV1, type AimsDeclaredSignerV1,
  type AimsStatementInputsV1, type AimsFactSubjectV1, type AimsFactSourceV1, type AimsFactSourceKind, type SourcedFactV1,
  type AimsConformanceStatementV1, type AimsRequirementId,
} from '@agenticprimitives/registry-kit/conformance';
import { deploymentRecord, deriveHomeVars, AIMS_ABSENT_INPUTS, aimsDeclarationFindings, demoSettingFindings, runtimeSettingFindings, type EstateDeclaration } from './estate-shape.mts';

import { isRemainingGate, adapterGate } from './lib/faithnet-remaining-gates.mts';
import { censusGate, releasedAdapterCensus } from './lib/faithnet-adapter-census.mts';
import { federationSignatureGate, strictProfileReport, readRunnerKey, sameSubject, verifyScopedOutput, outputFile } from './lib/faithnet-gate-reports.mts';

export const STANDARDS_LOCK_FILE = 'node_modules/@agenticprimitives/registry-kit/dist/standards-lock.json';
export const REQUIREMENTS_FILE = 'scripts/aims-requirements.json';
interface Requirement {
  mechanism: string; gate: string | null; described: boolean; implemented: boolean; enforcedAtBoundary: boolean;
}

/** Preserve each other estate's gate assignments, including deployments on the same chain. */
export function requirementsFor(root: string, subject: AimsFactSubjectV1): Record<string, Requirement> {
  const file: { requirements: Record<string, Requirement>; gateProfiles?: { subject: AimsFactSubjectV1; gates: Record<string, string>; boundaryEvidence?: Record<string, string>; releasedImplementations?: Record<string, string> }[] }
    = JSON.parse(readFileSync(join(root, REQUIREMENTS_FILE), 'utf8'));
  const profiles = file.gateProfiles?.filter(p => sameSubject(p.subject, subject)) ?? [];
  if (profiles.length > 1) throw new Error('ambiguous requirement gate profile');
  for (const [id, gate] of Object.entries(profiles[0]?.gates ?? {})) {
    if (!file.requirements[id] || !gate) throw new Error('invalid requirement gate override ' + id);
    file.requirements[id].gate = gate;
  }
  for (const [id, source] of Object.entries(profiles[0]?.releasedImplementations ?? {})) {
    if (!profiles[0]?.gates[id] || !profiles[0].boundaryEvidence?.[id] || !file.requirements[id] ||
        !/^https:\/\/github\.com\/agentictrustlabs\/[a-zA-Z0-9_-]+\/commit\/[0-9a-f]{40}$/.test(source))
      throw new Error('missing scoped release evidence for ' + id);
    file.requirements[id].implemented = true;
  }
  for (const [id, mechanism] of Object.entries(profiles[0]?.boundaryEvidence ?? {})) {
    const row = file.requirements[id];
    if (!profiles[0]?.gates[id] || !row?.implemented || typeof mechanism !== 'string' || !mechanism.trim())
      throw new Error('invalid scoped boundary evidence ' + id);
    row.enforcedAtBoundary = true;
    row.mechanism = mechanism;
  }
  return file.requirements;
}
export const DEFAULT_RETENTION_DAYS = 30;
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

export const fileDigest = (root: string, ref: string): `sha256:${string}` => `sha256:${createHash('sha256').update(readFileSync(join(root, ref.split('#')[0]))).digest('hex')}`;

type Deployment = Record<string, unknown>;
const lower = (a: unknown) => String(a ?? '').toLowerCase();

export interface GatherOptions {
  root: string;
  declarationFile: string;
  now: string;
  chain: ChainReader | null;
  /** A JSON file with reports: [{ signer, jws }], one signed GateReportV1 per gate. */
  gatesReport?: string;
  /** For tests: the deployment record to read instead of the pinned one (a path relative to root). */
  deploymentFile?: string;
}

/** The runner keys come from the operator's checked-in doctor configuration, never from the report. */
async function readGateReports(root: string, file: string, subject: AimsFactSubjectV1) {
  const lock = JSON.parse(readFileSync(join(root, 'agentic.lock.json'), 'utf8'));
  const keys: AimsDeclaredSignerV1[] = lock.doctor?.aimsConformance?.signers ?? [];
  const scopedKey = readRunnerKey(root);
  const bundle = JSON.parse(readFileSync(join(root, file), 'utf8'));
  if (!Array.isArray(bundle.reports) || !bundle.reports.length) throw new Error('expected signed AIMS gate reports');
  const reports = new Map<string, GateReportV1>();
  for (const entry of bundle.reports) {
    if (entry.signer === scopedKey.id) {
      const report = await verifyScopedOutput(entry.jws, scopedKey, subject, dirname(join(root, file)));
      if (reports.has(report.gateId)) throw new Error(`duplicate gate report: ${report.gateId}`);
      reports.set(report.gateId, report);
      continue;
    }
    const declared = keys.filter(key => key.id === entry.signer && key.kinds.includes('gate'));
    if (declared.length !== 1) throw new Error('gate runner needs one declared public key');
    const checked = await verifyGateReport(entry.jws, declared[0]!.jwk);
    if (!checked.ok || checked.value.kid !== entry.signer) throw new Error('invalid gate report signature');
    const report = checked.value.report;
    if (isRemainingGate(report.gateId) || [federationSignatureGate.id, censusGate, 'verify-faithnet-resource-subject', 'verify-faithnet-workload-enrollment', 'verify-faithnet-revocation-and-risk'].includes(report.gateId)) throw new Error('boundary evidence requires the scoped runner');
    if (report.subject.estate !== subject.estate || report.subject.chainId !== subject.chainId ||
        report.subject.deployment !== subject.deployment) throw new Error('gate report belongs to another estate or deployment');
    if (reports.has(report.gateId)) throw new Error(`duplicate gate report: ${report.gateId}`);
    reports.set(report.gateId, report);
  }
  return reports;
}

// A snapshot can establish a known missing declaration. Clearing this blocker also requires evidence of
// deployed enforcement for active assignments. An empty source census by itself cannot do so.
function confirmedAdapterGaps(root: string, file: string, report?: GateReportV1) {
  if (!report || report.gateId !== censusGate || report.result !== 'green' || report.checks.skipped) return null;
  const source = releasedAdapterCensus(root);
  const retained = readFileSync(join(dirname(join(root, file)), outputFile(report)), 'utf8');
  if (retained.split('\n')[0] !== JSON.stringify(source) || !source.capabilities.length) return null;
  return { capabilities: source.capabilities };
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
  const dep = JSON.parse(readFileSync(join(o.root, depFile), 'utf8')) as Deployment;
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
    return notAvailableFact({ reason: why, subject, source: decl('estate-declaration aims.absent') });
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
  const mechanisms = requirementsFor(o.root, subject);
  const reports = o.gatesReport ? await readGateReports(o.root, o.gatesReport, subject) : new Map<string, GateReportV1>();
  const doorReport = reports.get(federationSignatureGate.id);
  const age = doorReport ? Date.parse(o.now) - Date.parse(doorReport.finishedAt) : Infinity;
  const currentStrict = doorReport && o.gatesReport && age >= 0 && age <= AIMS_FACT_MAX_AGE_MS.gate &&
    strictProfileReport(doorReport, dirname(join(o.root, o.gatesReport)));
  const census = reports.get(censusGate);
  const censusAge = census ? Date.parse(o.now) - Date.parse(census.finishedAt) : Infinity;
  const gaps = o.gatesReport && censusAge >= 0 && censusAge <= AIMS_FACT_MAX_AGE_MS.gate
    ? confirmedAdapterGaps(o.root, o.gatesReport, census) : null;
  const requirements = Object.entries(mechanisms).map(([id, r]) => {
    const report = r.gate ? reports.get(r.gate) : undefined;
    const age = report ? Date.parse(o.now) - Date.parse(report.finishedAt) : Infinity;
    const fresh = age >= 0 && age <= AIMS_FACT_MAX_AGE_MS.gate;
    const green = report?.result === 'green' && report.checks.skipped === 0 &&
      report.requirements.includes(id as AimsRequirementId) && fresh;
    return fact({
      id: id as AimsRequirementId, mechanism: r.mechanism, gate: r.gate ?? 'none',
      lastGreen: green ? report.finishedAt : null, described: r.described,
      implemented: r.implemented || (green && r.gate === adapterGate),
      enforcedAtBoundary: r.enforcedAtBoundary || (green && r.gate === adapterGate), independentlyVerified: false,
    }, green
      ? { ...fileSource('gate', `${o.gatesReport}#${id}`, 'signed gate report'), at: report.finishedAt }
      : fileSource('gate', `${REQUIREMENTS_FILE}#${id}`, 'no current signed pass for this requirement'));
  });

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
    operationalKeys: fact({ deployer: String(dep.deployer ?? ''), keys: opKeys, paymasterDevMode: dep.paymasterDevMode === true }, manifest('deployment record paymasterDevMode')),
    keyService: absence('keyService'),
    contracts: absence('contracts'),
    durableResume: absence('durableResume'),
    missingAdapters: gaps && census
      ? fact(gaps, { ...fileSource('gate', `${o.gatesReport}#missingAdapters`, censusGate), at: census.finishedAt })
      : absence('missingAdapters'),
    httpSignatureProfile: currentStrict
      ? fact({ profile: 'strict' as const }, { ...fileSource('gate', `${o.gatesReport}#httpSignatureProfile`, federationSignatureGate.id), at: doorReport.finishedAt })
      : absence('httpSignatureProfile'),
    requirements,
  };
  return { inputs, subject };
}

/** Check a fact's attestation the way a verifier with the repository and an RPC would. */
export function attestationVerifier(root: string, chain: ChainReader | null) {
  return async (f: { name?: string; value?: unknown; subject?: AimsFactSubjectV1; source: AimsFactSourceV1 }): Promise<boolean> => {
    const a = f.source.attestation;
    if (a.kind === 'output-digest') {
      try {
        if (fileDigest(root, f.source.ref) !== a.outputDigest) return false;
        if (f.source.kind !== 'gate') return true;
        if (f.name === 'missingAdapters') {
          const [file, id] = f.source.ref.split('#');
          if (!file || id !== f.name || !f.subject) return false;
          const report = (await readGateReports(root, file, f.subject)).get(censusGate);
          const gaps = confirmedAdapterGaps(root, file, report);
          return !!gaps && report?.finishedAt === f.source.at && JSON.stringify(f.value) === JSON.stringify(gaps);
        }
        if (f.name === 'httpSignatureProfile') {
          const [file, id] = f.source.ref.split('#');
          if (!file || id !== f.name || !f.subject || (f.value as { profile?: string })?.profile !== 'strict') return false;
          const report = (await readGateReports(root, file, f.subject)).get(federationSignatureGate.id);
          return report?.finishedAt === f.source.at && strictProfileReport(report, dirname(join(root, file)));
        }
        const row = f.value as AimsStatementInputsV1['requirements'][number]['value'];
        if (!row || f.name !== `requirements.${row.id}`) return false;
        if (!f.subject) return false;
        const mechanism = requirementsFor(root, f.subject)[row.id];
        if (!mechanism || row.gate !== (mechanism.gate ?? 'none') || row.mechanism !== mechanism.mechanism ||
            row.described !== mechanism.described || row.independentlyVerified !== false) return false;
        const measuredAdapter = mechanism.gate === adapterGate && row.lastGreen !== null;
        if (row.implemented !== (mechanism.implemented || measuredAdapter) ||
            row.enforcedAtBoundary !== (mechanism.enforcedAtBoundary || measuredAdapter)) return false;
        if (row.lastGreen === null) return f.source.ref === `${REQUIREMENTS_FILE}#${row.id}`;
        const [file, id] = f.source.ref.split('#');
        if (!file || id !== row.id || !f.subject) return false;
        const report = (await readGateReports(root, file, f.subject)).get(row.gate);
        return report?.result === 'green' && report.checks.skipped === 0 && report.requirements.includes(row.id)
          && row.lastGreen === report.finishedAt && f.source.at === report.finishedAt;
      } catch { return false; }
    }
    if (a.kind === 'chain-read') {
      if (!chain) return false;
      if ((await chain.blockHash(a.blockNumber)) !== a.blockHash) return false;
      return aimsChainReadResultDigest(await chain.call(a.read.to, a.read.data, a.blockNumber)) === a.resultDigest;
    }
    return false; // a signature attestation needs a declared producer key; none is declared here
  };
}

export async function generateEstateStatement(o: GatherOptions): Promise<AimsConformanceStatementV1> {
  const { inputs, subject } = await gatherAimsInputs(o);
  return generateAimsConformanceStatement(inputs, { subject, now: o.now, verifyAttestation: attestationVerifier(o.root, o.chain) });
}

// ── CLI ────────────────────────────────────────────────────────────────────────────────────────────────────────────
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const flag = (n: string) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : undefined);
  const estate = flag('estate');
  if (!estate) { console.error('usage: aims-statement.mts --estate <id> [--gates signed-gate-reports.json] [--out file]   (AIMS_RPC_URL required)'); process.exit(2); }
  const rpc = process.env.AIMS_RPC_URL;
  const root = resolve(new URL('..', import.meta.url).pathname);
  try {
    const s = await generateEstateStatement({ root, declarationFile: `estates/${estate}.estate.json`, now: new Date().toISOString(), chain: rpc ? rpcChainReader(rpc) : null, gatesReport: flag('gates') });
    const out = flag('out');
    if (out) writeFileSync(out, JSON.stringify(s, null, 2));
    console.log(`${s.estate} · ${s.subject.deployment} · claimable ${s.claimable}`);
    for (const b of s.blockedBy) console.log(`  ✗ ${b}: ${(s.blockedDetail[b] ?? []).join(' · ').slice(0, 300)}`);
    console.log(`  rows demonstrated: ${s.rows.filter((r) => r.assurance === 'demonstrated').map((r) => r.id).join(', ') || 'none'}`);
    if (out) console.log(`  written ${out} (UNSIGNED — signing is the registry agent's statement-scope key ceremony)`);
  } catch (e) { console.error(`no statement: ${e instanceof Error ? e.message : String(e)}`); process.exit(1); }
}
