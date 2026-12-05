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

// A passing checklist must carry the matching release, the measured inventory and its receipts.
function checkPassingEvidence(id: string, observations: Observation[]) {
  const details = Object.fromEntries(observations.map(o => [o.name, o.detail])) as Record<string, any>;
  const release = details['serving-release'];
  const need = (condition: unknown) => { if (!condition) throw new Error('incomplete passing Faithnet evidence'); };
  need(Array.isArray(release) && release.length === 2 &&
    release.every((v, i) => v.app === ['agent-runtime', 'home-mcp'][i] && /^[a-f0-9-]{36}$/.test(v.version) &&
      /^[a-f0-9]{40}$/.test(v.source) && Number.isFinite(Date.parse(v.deployedAt))) &&
    JSON.stringify(release) === JSON.stringify(details['release-still-serving']));
  if (id === expiryGate) {
    const { classes, homeSessions } = details['credential-inventory'];
    const { missing, liveAndLocalClasses, testRevision } = details['consumer-coverage'];
    need(Array.isArray(classes) && classes.length > 0 && new Set(classes).size === classes.length &&
      Array.isArray(missing) && missing.length === 0 && Array.isArray(liveAndLocalClasses) &&
      classes.length === liveAndLocalClasses.length && classes.every(c => liveAndLocalClasses.includes(c)) &&
      /^[a-f0-9]{40}$/.test(testRevision) && homeSessions?.subjects > 0 && homeSessions.subjects === homeSessions.acceptedAtResource);
    const receipts = details['native-resources'];
    need(Array.isArray(receipts) && ['ask-as-me-wire', 'vault-record-scope-grant'].every(id =>
      receipts.some(r => r.credentialClass === id && r.originalRead === 200 && r.expiredRead === 401 &&
        r.renewedRead === 200 && r.originalAfterRenewal === 401)));
    const c = details['outbound-connector'];
    need(c.beforeExpiry === 'called' && c.afterExpiry === 'credential required' && c.afterRenewal === 'called' &&
      c.sameProviderCredentialAfterConsentExpired === 'accepted at provider' && c.fixtureRemoved === true);
    return;
  }
  const { definitions, release: approvedRelease } = details['published-and-approved'];
  need(approvedRelease === release[0].source && Array.isArray(definitions) && definitions.length === 6 &&
    new Set(definitions.map(d => d.name)).size === 6 && definitions.every(d => /^0x[a-f0-9]{64}$/.test(d.expectedAdapterOnlyDigest) &&
      d.publishedDigest === d.expectedAdapterOnlyDigest && d.releasedDigest === d.expectedAdapterOnlyDigest && d.missing?.length === 0));
  const standards = details['released-standards'];
  need(standards.installed && standards.installed === standards.releasePin && standards.matched === 13 && standards.reviewed === 13 &&
    Array.isArray(standards.sources) && standards.sources.length >= 13 && standards.sources.every((s: {digest:string}) => /^sha256:[a-f0-9]{64}$/.test(s.digest)));
  const town = details['town-a2a'], mcp = details['estate-mcp'];
  need(town.skill === 'town.estate' && town.estate === 'faithnet' && town.endpoint === 'https://town.faithnet.io/a2a' &&
    mcp.peer === '@modelcontextprotocol/sdk' && mcp.observations?.length === 2 &&
    new Set(mcp.observations.map((v: {matchedSubject:string}) => v.matchedSubject)).size === 2 &&
    mcp.observations.every((v: {resource:string}) => v.resource === 'https://home-mcp.faithnet.io/mcp'));
  need(/^sha256:[a-f0-9]{64}$/.test(details['native-transport-security']));
  const peers = details['protocol-security'];
  need(Array.isArray(peers) && peers.length === 4 && ['wimse-credential','authzen-pdp','oauth-outbound','shared-signals'].every(name =>
    peers.some(v => v.profile === name && v.release === release[0].source && v.boundary && ['verified','disabled'].includes(v.disposition))));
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
  if (verdict.result === 'green') checkPassingEvidence(report.gateId, evidence.observations);
}
