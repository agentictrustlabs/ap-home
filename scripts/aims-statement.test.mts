// aims-w2 H13 — the AIMS conformance statement is generated from the estate declaration, the pinned deployment record and
// the chain, by Ring 0's generator. Run: pnpm exec tsx --test scripts/aims-statement.test.mts
// Real: the generator (registry-kit/conformance), the estate declarations, the pinned generation-4 records, the standards
// lock, the estate-shape checks. Stand-in: the chain (a reader answering what faithchain's timelock answered on
// 2026-12-04, getMinDelay = 86400, at a fixed block).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { aimsDeclarationFindings, readDeclarations, type EstateDeclaration } from './estate-shape.mts';
import { generateEstateStatement, gatherAimsInputs, attestationVerifier, requirementsFor, type ChainReader } from './aims-statement.mts';
import { generateAimsConformanceStatement, signGateReport, webCryptoJwsSigner, type GateReportV1 } from '@agenticprimitives/registry-kit/conformance';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const NOW = '2026-12-04T12:00:00.000Z';
const BLOCK = { number: '4815162', hash: `0x${'ab'.repeat(32)}` };
const DELAY_86400 = `0x${(86_400).toString(16).padStart(64, '0')}`;
const chain = (over: Partial<{ hash: string; result: string }> = {}): ChainReader => ({
  async head() { return BLOCK; },
  async blockHash(n) { return n === BLOCK.number ? (over.hash ?? BLOCK.hash) : `0x${'00'.repeat(32)}`; },
  async call(_to, data, block) { assert.equal(data, '0xf27a0c92'); assert.equal(block, BLOCK.number); return over.result ?? DELAY_86400; },
});
const tmp = mkdtempSync(join(tmpdir(), 'aims-statement-'));
/** A declaration written beside the real ones' shape: the real faithnet file, edited. Returns its path relative to the repo. */
const declared = (name: string, edit: (d: EstateDeclaration & Record<string, unknown>) => void): string => {
  const d = JSON.parse(readFileSync(join(ROOT, 'estates/faithnet.estate.json'), 'utf8'));
  edit(d);
  const f = join(tmp, `${name}.estate.json`);
  writeFileSync(f, JSON.stringify(d, null, 2));
  return relative(ROOT, f);
};
const base = { root: ROOT, now: NOW, chain: chain() };

test('faithnet: an honest claimable:false statement, every blocker named, from the declaration and the record', async () => {
  const s = await generateEstateStatement({ ...base, declarationFile: 'estates/faithnet.estate.json' });
  assert.equal(s.estate, 'eip155:34348:0xB3a7038efc6c4ED12cF9C633a59A215Ca0F82A2e');
  assert.deepEqual(s.subject, { chainId: 34348, deployment: 'faithchain-generation-4' });
  assert.equal(s.claimable, false);
  assert.deepEqual(s.blockedBy, ['persona-signing', 'single-key-or-weak-governance', 'operational-keys', 'raw-digest-signing', 'unaudited-generation', 'preview-durable-resume', 'missing-adapter', 'http-signature-default-profile', 'undemonstrated-requirement']);
  assert.ok(s.blockedDetail['single-key-or-weak-governance']?.includes('privileged-role-held-by-deployer'));
  assert.ok(s.blockedDetail['operational-keys']?.includes('paymaster-dev-mode'));
  // the delay was read (86400 ≥ the floor), so the timelock-delay sub-conditions do NOT appear — the read is real input
  assert.ok(!s.blockedDetail['single-key-or-weak-governance']?.some((x) => x.startsWith('timelock')));
  assert.equal(s.rows.length, 17);
  assert.match(s.retentionPolicy, /faithnet-vault-audit-archive/);
});

test('NEGATIVE TWIN: the delay read from the chain decides — a zero-delay timelock is named', async () => {
  const s = await generateEstateStatement({ ...base, chain: chain({ result: `0x${'0'.repeat(64)}` }), declarationFile: 'estates/faithnet.estate.json' });
  assert.ok(s.blockedDetail['single-key-or-weak-governance']?.includes('timelock-zero-delay'));
});

test('persona signing is read from the declaration: a production-shaped declaration clears ONLY that condition', async () => {
  const prod = declared('prod', (d) => { d.stage = 'production'; d.homeSettings = { DEMO_PERSONAS_ENABLED: 'false', DEMO_PERSONA_SYSTEM_SIGNING: 'false' }; delete d.runtimeSettings; delete d.vaultSettings; });
  const s = await generateEstateStatement({ ...base, declarationFile: prod });
  assert.ok(!s.blockedBy.includes('persona-signing'));
  assert.equal(s.claimable, false);
  assert.ok(s.blockedBy.includes('single-key-or-weak-governance'));
});

test('NEGATIVE TWIN: a production declaration that still turns personas on is a shape finding, and makes no statement', async () => {
  const bad = declared('prod-personas', (d) => { d.stage = 'production'; });
  const d = JSON.parse(readFileSync(join(ROOT, bad), 'utf8')) as EstateDeclaration;
  const { demoSettingFindings } = await import('./estate-shape.mts');
  assert.ok(demoSettingFindings(d).length > 0);
  await assert.rejects(generateEstateStatement({ ...base, declarationFile: bad }), /homeSettings\.DEMO_PERSONAS_ENABLED/);
});

test('a production estate with no registry agent is a finding, and no statement is generated about anyone else', async () => {
  const none = declared('no-registry', (d) => { d.stage = 'production'; delete (d.agents as Record<string, string>).registry; });
  const d = JSON.parse(readFileSync(join(ROOT, none), 'utf8')) as EstateDeclaration;
  assert.deepEqual(aimsDeclarationFindings(d).map((f) => f.what), ['agents.registry']);
  await assert.rejects(generateEstateStatement({ ...base, declarationFile: none }), /agents\.registry absent on an estate declared production/);
  // twin: development may go without one (a warning, not a finding)
  assert.deepEqual(aimsDeclarationFindings({ ...d, stage: 'development' }), []);
});

test('NEGATIVE TWIN: the declaration may only declare absences — a clearing value or a missing reason is refused', async () => {
  const clearing = declared('clearing', (d) => { (d.aims as Record<string, unknown>).keyService = { signsRawDigestForRoleKeys: false }; });
  assert.deepEqual(aimsDeclarationFindings(JSON.parse(readFileSync(join(ROOT, clearing), 'utf8'))).map((f) => f.what), ['aims.keyService']);
  await assert.rejects(generateEstateStatement({ ...base, declarationFile: clearing }), /aims\.keyService/);
  const unexplained = declared('unexplained', (d) => { delete (d.aims as { absent: Record<string, string> }).absent.contracts; });
  await assert.rejects(generateEstateStatement({ ...base, declarationFile: unexplained }), /contracts has no producer/);
});

test('NEGATIVE TWIN: an edited fact is refused — the declaration changed after it was read, or the chain disagrees', async () => {
  const f = declared('edited', () => undefined);
  const { inputs, subject } = await gatherAimsInputs({ ...base, declarationFile: f });
  const ctx = { subject, now: NOW, verifyAttestation: attestationVerifier(ROOT, chain()) };
  await generateAimsConformanceStatement(inputs, ctx); // as read: accepted
  writeFileSync(join(ROOT, f), readFileSync(join(ROOT, f), 'utf8').replace('"development"', '"production"'));
  await assert.rejects(generateAimsConformanceStatement(inputs, ctx), /attestation/);
  const { inputs: again, subject: s2 } = await gatherAimsInputs({ ...base, declarationFile: 'estates/faithnet.estate.json' });
  await assert.rejects(generateAimsConformanceStatement(again, { subject: s2, now: NOW, verifyAttestation: attestationVerifier(ROOT, chain({ hash: `0x${'cd'.repeat(32)}` })) }), /attestation/);
});

test('no RPC ⇒ no statement (the delay is never assumed)', async () => {
  await assert.rejects(generateEstateStatement({ ...base, chain: null, declarationFile: 'estates/faithnet.estate.json' }), /AIMS_RPC_URL/);
});

test('only a current signed run for this gate, estate and deployment demonstrates a requirement', async () => {
  const root = mkdtempSync(join(tmp, 'signed-'));
  for (const path of ['estates', 'scripts', 'node_modules']) symlinkSync(join(ROOT, path), join(root, path));
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
  const key = { id: 'test-runner', kinds: ['gate'], jwk: await crypto.subtle.exportKey('jwk', pair.publicKey) };
  writeFileSync(join(root, 'agentic.lock.json'), JSON.stringify({ doctor: { aimsConformance: { signers: [key] } } }));
  const options = { ...base, root, declarationFile: 'estates/faithnet.estate.json', gatesReport: 'reports.json' };
  const signer = webCryptoJwsSigner(key.id, pair.privateKey);
  const { subject } = await gatherAimsInputs({ ...base, declarationFile: options.declarationFile });
  const report: GateReportV1 = {
    gateId: 'verify-aims-audit-store', runId: 'test', requirements: ['M14', 'M15'], subject,
    startedAt: NOW, finishedAt: NOW, result: 'green', checks: { passed: 2, total: 2, failed: 0, skipped: 0 },
    outputDigest: `sha256:${'ab'.repeat(32)}`,
  };
  const save = async (r: GateReportV1) => writeFileSync(join(root, 'reports.json'), JSON.stringify({
    reports: [{ signer: key.id, jws: await signGateReport(r, signer) }],
  }));
  const demonstrated = async () => (await generateEstateStatement(options)).rows.filter(r => r.assurance === 'demonstrated').map(r => r.id);
  await save(report);
  assert.deepEqual(await demonstrated(), ['M14', 'M15']);
  // The private resolver can withdraw an invitation without a delegation-manager transaction.
  await save({ ...report, gateId: 'verify-grant-revocation', requirements: ['M12'] });
  assert.deepEqual(await demonstrated(), []);
  for (const other of [
    { ...report, startedAt: '2026-11-01T00:00:00Z', finishedAt: '2026-11-01T00:00:00Z' },
    { ...report, checks: { passed: 1, skipped: 1, failed: 0, total: 2 } },
    { ...report, gateId: 'unrelated' },
  ]) { await save(other); assert.deepEqual(await demonstrated(), []); }
  await save({ ...report, subject: { ...subject, deployment: 'other' } });
  await assert.rejects(demonstrated(), /another estate or deployment/);
  for (const gateId of ['verify-faithnet-adapter-census', 'verify-faithnet-credential-expiration', 'verify-faithnet-adapter-security']) {
    await save({ ...report, gateId });
    await assert.rejects(demonstrated(), /scoped runner/);
  }
  await save(report);
  writeFileSync(join(root, 'agentic.lock.json'), '{}');
  await assert.rejects(demonstrated(), /declared public key/);
  writeFileSync(join(root, 'reports.json'), JSON.stringify({ at: NOW, results: [{ id: report.gateId, ok: true }] }));
  await assert.rejects(demonstrated(), /expected signed/);
});

test('every declared estate passes the AIMS shape; the two with registry agents generate', async () => {
  for (const d of readDeclarations()) assert.deepEqual(aimsDeclarationFindings(d), [], d.id);
  const withRegistry = readDeclarations().filter((d) => d.agents?.registry).map((d) => d.id);
  assert.deepEqual(withRegistry, ['faithnet', 'impact-agent']);
});

test('a Faithnet runner report is bound to its subject, gate and retained output bytes', async () => {
  const { gateResult, verifyScopedOutput, outputFile } = await import('./lib/faithnet-gate-reports.mts');
  const { gateOutputDigest } = await import('@agenticprimitives/registry-kit/conformance');
  const { subject } = await gatherAimsInputs({ ...base, declarationFile: 'estates/faithnet.estate.json' });
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
  const gate = 'verify-aims-admission';
  const marker = '✓ ' + gate;
  const key = { id: 'scoped', jwk: await crypto.subtle.exportKey('jwk', pair.publicKey), kinds: ['gate'] as ['gate'], scopes: [{ subject, gates: [gate] }] };
  const report: GateReportV1 = { gateId: gate, runId: 'fixture', requirements: ['M1'], subject,
    startedAt: NOW, finishedAt: NOW, ...gateResult(0, marker, marker), outputDigest: gateOutputDigest(Buffer.from(marker)) };
  const jws = await signGateReport(report, webCryptoJwsSigner(key.id, pair.privateKey));
  const dir = mkdtempSync(join(tmp, 'outputs-'));
  const raw = join(dir, outputFile(report));
  writeFileSync(raw, marker);
  assert.deepEqual(await verifyScopedOutput(jws, key, subject, dir), report);
  await assert.rejects(verifyScopedOutput(jws, key, { ...subject, chainId: 1 }, dir), /scope/);
  await assert.rejects(verifyScopedOutput(jws, { ...key, scopes: [{ subject, gates: [] }] }, subject, dir), /scope/);
  writeFileSync(raw, 'different');
  await assert.rejects(verifyScopedOutput(jws, key, subject, dir), /output digest/);
  for (const status of [null, 1]) assert.equal(gateResult(status, marker, marker).result, 'red');
  assert.equal(gateResult(0, 'no verdict', marker).result, 'red');
  assert.equal(gateResult(0, '⊘ skipped: missing input\n' + marker, marker).checks.skipped, 1);
});

test('the strict signature fact needs the named receiving door, chain, gate source and completed checks', async () => {
  const { strictProfileReport, outputFile, federationSignatureGate: gate, gateResult } = await import('./lib/faithnet-gate-reports.mts');
  const { gateOutputDigest } = await import('@agenticprimitives/registry-kit/conformance');
  const { subject } = await gatherAimsInputs({ ...base, declarationFile: 'estates/faithnet.estate.json' });
  const dir = mkdtempSync(join(tmp, 'signature-profile-'));
  const boundary = `boundary ${gate.boundary} ${subject.chainId} ${gate.origin}`;
  const make = (line: string, marker: string) => {
    const output = line + '\n' + marker;
    const r: GateReportV1 = { gateId: gate.id, runId: gate.revision + '/fixture', subject, requirements: [], startedAt: NOW, finishedAt: NOW,
      ...gateResult(0, output, gate.marker), outputDigest: gateOutputDigest(Buffer.from(output)) };
    writeFileSync(join(dir, outputFile(r)), output);
    return r;
  };
  const good = make(boundary, gate.marker);
  assert.ok(strictProfileReport(good, dir));
  assert.equal(strictProfileReport({ ...good, runId: 'other/fixture' }, dir), false);
  assert.equal(strictProfileReport(make(boundary.replace(gate.boundary, 'another-door'), gate.marker), dir), false);
  assert.equal(strictProfileReport(make(boundary, 'skipped'), dir), false);
});


test('the Faithnet release census checks every pinned playbook and names the missing capabilities once', async () => {
  const { releasedAdapterCensus } = await import('./lib/faithnet-adapter-census.mts');
  const { definitions, capabilities } = releasedAdapterCensus(ROOT);
  assert.equal(definitions.length, 6);
  assert.equal(capabilities.length, 60);
  assert.ok(definitions.every(d => /^0x[0-9a-f]{64}$/.test(d.digest)));
  assert.deepEqual(capabilities, [...new Set(definitions.flatMap(d => d.missing))].sort());
  assert.ok(capabilities.includes('treasury.fund'));
});

test('live demo gates belong only to the released Faithnet Estate subject', () => {
  const subject = JSON.parse(readFileSync(join(ROOT, 'scripts/faithnet-gate-runner.json'), 'utf8')).scopes[0].subject;
  assert.equal(requirementsFor(ROOT, subject).M2.gate, 'verify-faithnet-authority-paths');
  assert.equal(requirementsFor(ROOT, subject).M2.enforcedAtBoundary, true);
  assert.equal(requirementsFor(ROOT, subject).M3.implemented, true);
  assert.equal(requirementsFor(ROOT, subject).M10.gate, 'verify-faithnet-resource-subject');
  assert.equal(requirementsFor(ROOT, subject).M13.gate, 'verify-faithnet-revocation-and-risk');
  assert.equal(requirementsFor(ROOT, subject).M7.gate, 'verify-faithnet-resource-subject');
  assert.equal(requirementsFor(ROOT, subject).M12.gate, 'verify-faithnet-native-revocation');
  for (const other of [{ ...subject, deployment: 'other' }, { ...subject, estate: 'another-registry' }, { ...subject, chainId: 34349 }]) {
    assert.equal(requirementsFor(ROOT, other).M3.implemented, false);
    assert.equal(requirementsFor(ROOT, other).M13.gate, null);
    assert.equal(requirementsFor(ROOT, other).M2.enforcedAtBoundary, false);
    assert.equal(requirementsFor(ROOT, other).M2.gate, null);
    assert.equal(requirementsFor(ROOT, other).M7.gate, 'verify-home-mcp-authority');
    assert.equal(requirementsFor(ROOT, other).M12.gate, null);
  }
});


test('Faithnet remaining gates require the whole measured checklist and match the signed row and counts', async () => {
  const { expiryGate, adapterGate, remainingVerdict, verifyRemainingOutput } = await import('./lib/faithnet-remaining-gates.mts');
  for (const [gate, requirement, checks] of [
    [expiryGate, 'M4', ['serving-release','credential-inventory','native-resources','outbound-connector','consumer-coverage','release-still-serving']],
    [adapterGate, 'M17', ['serving-release','published-and-approved','released-standards','town-a2a','estate-mcp','native-transport-security','protocol-security','release-still-serving']],
  ] as const) {
    const source = 'a'.repeat(40), digest = 'a'.repeat(64);
    const serving = ['agent-runtime','home-mcp'].map(app => ({app, source, version:'33f6919b-72f0-460b-8028-da626b42c312', deployedAt:NOW}));
    const classes = ['ask-as-me-wire', 'vault-record-scope-grant', 'mcp-connector-bearer'];
    const details: Record<string, unknown> = {
      'serving-release': serving, 'release-still-serving': serving,
      'credential-inventory': {classes, homeSessions:{subjects:8, acceptedAtResource:8}},
      'consumer-coverage': {missing:[], liveAndLocalClasses:classes, testRevision:source},
      'native-resources': classes.slice(0, 2).map(credentialClass => ({credentialClass, originalRead:200, expiredRead:401, renewedRead:200, originalAfterRenewal:401})),
      'outbound-connector': {beforeExpiry:'called', afterExpiry:'credential required', afterRenewal:'called', sameProviderCredentialAfterConsentExpired:'accepted at provider', fixtureRemoved:true},
      'published-and-approved': {release:source, definitions:Array.from({length:6}, (_, i) => ({name:String(i), missing:[],
        expectedAdapterOnlyDigest:'0x'+digest, publishedDigest:'0x'+digest, releasedDigest:'0x'+digest}))},
      'released-standards': {installed:'test', releasePin:'test', matched:13, reviewed:13, sources:Array.from({length:13}, () => ({digest:'sha256:'+digest}))},
      'town-a2a': {skill:'town.estate', estate:'faithnet', endpoint:'https://town.faithnet.io/a2a'},
      'estate-mcp': {peer:'@modelcontextprotocol/sdk', observations:['a','b'].map(matchedSubject => ({matchedSubject, resource:'https://home-mcp.faithnet.io/mcp'}))},
      'native-transport-security': 'sha256:'+digest,
      'protocol-security': ['wimse-credential','authzen-pdp','oauth-outbound','shared-signals'].map(profile => ({profile, release:source, boundary:'https://example.test', disposition:'verified'})),
    };
    const observations = checks.map(name => ({name, passed:true, detail:details[name]}));
    const evidence = () => Buffer.from(JSON.stringify({gate, observations}));
    const report = () => ({gateId:gate, requirements:[requirement], ...remainingVerdict(gate, observations)}) as GateReportV1;
    const green = report();
    assert.equal(green.result, 'green');
    verifyRemainingOutput(green, evidence());
    const original = observations[0].detail;
    observations[0].detail = 'fixture claim without a release';
    assert.throws(() => verifyRemainingOutput(green, evidence()), /incomplete passing Faithnet evidence/);
    observations[0].detail = original;
    observations[2].passed = false;
    assert.equal(report().result, 'red');
    verifyRemainingOutput(report(), evidence());
    assert.throws(() => verifyRemainingOutput(green, evidence()), /totals/);
    assert.throws(() => verifyRemainingOutput({...report(), requirements:['M1']}, evidence()), /wrong Faithnet/);
    assert.throws(() => remainingVerdict(gate, observations.slice(1)), /incomplete/);
  }
});
