// Spec 450 §10.1. An operator key attests only the gates and subjects in its checked-in scope.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gateOutputDigest, verifyGateReport, type AimsFactSubjectV1, type GateReportV1 } from '@agenticprimitives/registry-kit/conformance';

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
  if (gateOutputDigest(readFileSync(join(directory, outputFile(report)))) !== report.outputDigest)
    throw new Error('gate output digest mismatch');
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
