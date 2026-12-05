// Spec 450 §10.1. An operator key attests only the gates and subjects in its checked-in scope.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gateOutputDigest, verifyGateReport, type AimsFactSubjectV1, type GateReportV1 } from '@agenticprimitives/registry-kit/conformance';

import { isRemainingGate, verifyRemainingOutput } from './faithnet-remaining-gates.mts';

export interface RunnerKey {
  id: string;
  jwk: JsonWebKey;
  kinds: ['gate'];
  scopes: { subject: AimsFactSubjectV1; gates: string[] }[];
}
export const readRunnerKey = (root: string): RunnerKey =>
  JSON.parse(readFileSync(join(root, 'scripts/faithnet-gate-runner.json'), 'utf8'));

export function sameSubject(a: AimsFactSubjectV1, b: AimsFactSubjectV1): boolean {
  return a.estate === b.estate && a.chainId === b.chainId && a.deployment === b.deployment;
}

export const outputFile = (report: GateReportV1) => report.outputDigest.slice('sha256:'.length) + '.txt';

export async function verifyScopedOutput(jws: string, key: RunnerKey, subject: AimsFactSubjectV1, directory: string) {
  const checked = await verifyGateReport(jws, key.jwk);
  if (!checked.ok || checked.value.kid !== key.id) throw new Error('invalid gate report signature');
  const report = checked.value.report;
  if (!sameSubject(subject, report.subject) || !key.scopes.some(scope =>
    sameSubject(scope.subject, subject) && scope.gates.includes(report.gateId))) throw new Error('gate outside runner scope');
  const bytes = readFileSync(join(directory, outputFile(report)));
  if (gateOutputDigest(bytes) !== report.outputDigest)
    throw new Error('gate output digest mismatch');
  if (isRemainingGate(report.gateId)) verifyRemainingOutput(report, bytes);
  return report;
}

// One process is one gate check. A timeout, missing success marker or skip can never attest a green run.
export function gateResult(status: number | null, output: string, marker: string) {
  const skipped = status === 0 && /^⊘ skipped:/m.test(output);
  const passed = status === 0 && !skipped && output.split('\n').some(line => line.startsWith(marker));
  return { result: passed ? 'green' as const : 'red' as const,
    checks: { total: 1, passed: Number(passed), skipped: Number(skipped), failed: Number(!passed && !skipped) } };
}

// Spec 450 §5.3, federation W2. Only this released verifier and this receiving boundary
// can supply Faithnet's HTTP signature profile fact.
export const federationSignatureGate = {
  id: 'faithnet-federation-door-signature',
  revision: '43b621731918c93e30b7e13e306c9dfec14f7392',
  origin: 'https://door-faithnet.ap-federation.faithnet.io',
  boundary: 'ap-federation-door:faithnet',
  marker: 'DOOR SIGNATURE GATE GREEN · 10 checks across 1 door(s), incl. 7 refusals',
} as const;

export function strictProfileReport(report: GateReportV1 | undefined, outDir: string): boolean {
  if (!report || report.gateId !== federationSignatureGate.id || report.result !== 'green' ||
      report.checks.skipped || !report.runId.startsWith(federationSignatureGate.revision + '/')) return false;
  const lines = readFileSync(join(outDir, outputFile(report)), 'utf8').split('\n');
  return lines.includes(`boundary ${federationSignatureGate.boundary} ${report.subject.chainId} ${federationSignatureGate.origin}`) &&
    lines.includes(federationSignatureGate.marker);
}

/** M13 requires the native resources and the optional client to demonstrate their own post-notice decisions. */
export async function withdrawalEvidence(entries: { signer: string; jws: string }[], key: RunnerKey, target: AimsFactSubjectV1, directory: string) {
  const required = new Set(['verify-faithnet-native-revocation','verify-faithnet-resource-subject']);
  const inputs: GateReportV1[] = [];
  const evidence: Record<string, unknown> = {};
  for (const entry of entries) {
    const report = await verifyScopedOutput(entry.jws, key, target, directory);
    if (!required.has(report.gateId)) continue;
    if (entry.signer !== key.id || report.result !== 'green' || report.checks.skipped || report.checks.failed) throw new Error('missing passing revocation evidence');
    required.delete(report.gateId);
    const rows = readFileSync(join(directory, outputFile(report)), 'utf8').split('\n').filter(l => l.startsWith('{')).map(l => JSON.parse(l));
    if (report.gateId === 'verify-faithnet-native-revocation') {
      const v = rows.find(r => r.revokedGrantsInTransaction === 2);
      if (!v || v.firstRead !== 200 || v.firstReadAfterReceipt !== 401 || v.resumeStatus !== 401 || !v.unexpired ||
          v.vaultWarmRead !== 200 || v.vaultControlAfterReceipt !== 200 || v.vaultFirstReadAfterReceipt !== 401 || v.derivedChainAfter !== 'revoked')
        throw new Error('missing first post-receipt decision at the runtime and vault');
      evidence.native = { transaction: v.transaction, blockHash: v.blockHash, runtime: v.firstReadAfterReceipt, vault: v.vaultFirstReadAfterReceipt };
    } else {
      const v = rows.find(r => r.notice);
      if (!v || v.warmRead !== 200 || v.firstReadAfterNotice !== 401 || v.refreshAfterNotice !== 'invalid_grant' ||
          v.newConsentRead !== 200 || !v.duplicateNoticePreservedNewConsent || !rows.some(r => r.otherSubjectRead === 200))
        throw new Error('missing consumer withdrawal or recovery evidence');
      evidence.client = { notice: v.notice, effectiveAt: v.effectiveAt, consumer: v.consumer, firstRead: v.firstReadAfterNotice };
    }
    inputs.push(report);
  }
  if (required.size) throw new Error('incomplete revocation and withdrawal bundle');
  const startedAt = inputs.map(r => r.startedAt).sort()[0]!;
  const finishedAt = inputs.map(r => r.finishedAt).sort().at(-1)!;
  return { startedAt, finishedAt, output: JSON.stringify({ inputs: inputs.map(r => ({ gateId: r.gateId, outputDigest: r.outputDigest })), ...evidence }) +
    '\n✓ verify-faithnet-revocation-and-risk · native and OAuth consumers checked independently\n' };
}
