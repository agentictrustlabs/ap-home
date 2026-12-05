// Spec 450 §§7, 8 and 12. Only the Faithnet operator signs these release-scoped observations.
import type { GateReportV1 } from '@agenticprimitives/registry-kit/conformance';

export const expiryGate = 'verify-faithnet-credential-expiration';
export const adapterGate = 'verify-faithnet-adapter-security';
export const isRemainingGate = (id: string) => id === expiryGate || id === adapterGate;
const expected = {
  [expiryGate]: ['serving-release', 'credential-inventory', 'native-resources', 'outbound-connector', 'consumer-coverage', 'release-still-serving'],
  [adapterGate]: ['serving-release', 'published-and-approved', 'released-standards', 'town-a2a', 'estate-mcp', 'native-transport-security', 'protocol-security', 'release-still-serving'],
};
export type Observation = { name: string; passed: boolean; detail: unknown };
export function remainingVerdict(id: string, observations: Observation[]) {
  const names = id === expiryGate ? expected[expiryGate] : id === adapterGate ? expected[adapterGate] : undefined;
  if (!names || observations.length !== names.length || observations.some((o, i) =>
    o.name !== names[i] || typeof o.passed !== 'boolean' || o.detail == null)) throw new Error('incomplete Faithnet gate output');
  const passed = observations.filter(o => o.passed).length;
  return { result: passed === names.length ? 'green' as const : 'red' as const,
    checks: { total: names.length, passed, failed: names.length - passed, skipped: 0 } };
}

export function verifyRemainingOutput(report: GateReportV1, bytes: Buffer) {
  const evidence = JSON.parse(bytes.toString('utf8'));
  const requirement = report.gateId === expiryGate ? 'M4' : 'M17';
  if (report.requirements.length !== 1 || report.requirements[0] !== requirement ||
      evidence.gate !== report.gateId || !Array.isArray(evidence.observations)) throw new Error('wrong Faithnet requirement evidence');
  const verdict = remainingVerdict(report.gateId, evidence.observations);
  for (const k of ['total', 'passed', 'failed', 'skipped'] as const) {
    if (verdict.checks[k] !== report.checks[k]) throw new Error('signed Faithnet check totals differ from observations');
  }
  if (verdict.result !== report.result) throw new Error('signed Faithnet result differs from observations');
}
