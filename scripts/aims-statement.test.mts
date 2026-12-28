// aims-w2 H13 — the AIMS conformance statement is generated from the estate declaration, the pinned deployment record and
// the chain, by Ring 0's generator. Run: pnpm exec tsx --test scripts/aims-statement.test.mts
// Real: the generator (registry-kit/conformance), the estate declarations, the pinned deployment records, the standards
// lock, the estate-shape checks. Stand-in: the chain (a reader answering what faithchain's timelock answered on
// 2026-12-04, getMinDelay = 86400, at a fixed block).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { AIMS_DEFAULT_ABSENCES, aimsDeclarationFindings, readDeclarations, type EstateDeclaration } from './estate-shape.mts';
import { buildDeclaration } from './estate-oneclick/declaration.mts';
import { generateEstateStatement, gatherAimsInputs, attestationVerifier, keyPolicyOptions, type ChainReader } from './aims-statement.mts';
import { generateAimsConformanceStatement } from '@agenticprimitives/registry-kit/conformance';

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
  assert.deepEqual(s.subject, { chainId: 34348, deployment: 'faithchain-5-generation-5' });
  assert.equal(s.claimable, false);
  assert.deepEqual(s.blockedBy, ['persona-signing', 'single-key-or-weak-governance', 'operational-keys', 'raw-digest-signing', 'unaudited-generation', 'preview-durable-resume', 'missing-adapter', 'http-signature-default-profile', 'undemonstrated-requirement']);
  // The deployer gave up every seat on 2026-12-16; what still weakens this chain's governance is named.
  assert.ok(!s.blockedDetail['single-key-or-weak-governance']?.includes('privileged-role-held-by-deployer'));
  assert.ok(s.blockedDetail['single-key-or-weak-governance']?.includes('guardian-not-a-quorum'));
  assert.ok(s.blockedDetail['operational-keys']?.includes('paymaster-dev-mode'));
  // the delay was read (86400 ≥ the floor), so the timelock-delay sub-conditions do NOT appear — the read is real input
  assert.ok(!s.blockedDetail['single-key-or-weak-governance']?.some((x) => x.startsWith('timelock')));
  assert.equal(s.rows.length, 17);
  assert.match(s.retentionPolicy, /faithnet-vault-audit-archive/);
});

test('ADR-0064: new and tracked estates identify missing automated evidence for the deployed generation', () => {
  const next = buildDeclaration({ name: 'Example', requestedBy: `0x${'ab'.repeat(20)}`, workersSubdomain: 'example' });
  const reason = next.aims.absent.contracts;
  assert.match(reason, /automated audit ledger/);
  assert.match(reason, /deployed contract generation/);
  assert.match(reason, /ADR-0064/);
  for (const d of readDeclarations()) assert.doesNotMatch(d.aims?.absent?.contracts ?? '', /external audit/i, d.id);
});

test('a legacy or custom explanation remains an absence with the original declaration as its source', async () => {
  const legacy = 'no audit-ledger producer exists in this repository; the deployed contract generation has no external audit (audit 2026-12-02 CR-6, accepted on development estates)';
  const custom = 'No verified ledger entry for the estate after the last migration';
  for (const [id, reason, expected] of [
    ['legacy', legacy, AIMS_DEFAULT_ABSENCES.contracts],
    ['custom', custom, custom],
  ] as const) {
    const file = declared(id, (d) => { d.aims!.absent!.contracts = reason; });
    const original = readFileSync(join(ROOT, file), 'utf8');
    const s = await generateEstateStatement({ ...base, declarationFile: file });
    assert.equal(s.claimable, false);
    assert.ok(s.blockedBy.includes('unaudited-generation'));
    assert.deepEqual(s.blockedDetail['unaudited-generation'], [`not-available: ${expected}`]);
    const fact = s.facts.entries.find((e) => e.name === 'contracts');
    assert.equal(fact?.kind, 'estate-declaration');
    assert.equal(fact?.ref, file);
    assert.equal(readFileSync(join(ROOT, file), 'utf8'), original);
  }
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

test('a fresh green gate report demonstrates its rows; a stale one demonstrates none', async () => {
  const report = (at: string) => {
    const f = join(tmp, `report-${at.slice(0, 10)}.json`);
    writeFileSync(f, JSON.stringify({ at, home: 'https://www.faithnet.me', passed: 2, failed: 1, results: [
      { id: 'verify-aims-audit-store', spec: '450', ok: true, required: true, ms: 1, status: 'passed', tail: [] },
      { id: 'verify-grant-revocation', spec: '370', ok: false, required: true, ms: 1, status: 'failed', tail: [] },
      { id: 'verify-intent-trace', spec: '414', ok: true, required: true, ms: 1, status: 'passed', tail: [] },
    ], ledger: [] }));
    return relative(ROOT, f);
  };
  const fresh = await generateEstateStatement({ ...base, declarationFile: 'estates/faithnet.estate.json', gatesReport: report('2026-12-04T06:00:00.000Z') });
  assert.deepEqual(fresh.rows.filter((r) => r.assurance === 'demonstrated').map((r) => r.id), ['M11', 'M14', 'M15']);
  assert.ok(fresh.blockedDetail['undemonstrated-requirement']?.includes('M12'));
  const stale = await generateEstateStatement({ ...base, declarationFile: 'estates/faithnet.estate.json', gatesReport: report('2026-11-20T06:00:00.000Z') });
  assert.deepEqual(stale.rows.filter((r) => r.assurance === 'demonstrated'), []);
});

test('every declared estate passes the AIMS shape; the estates with registry agents are known', async () => {
  for (const d of readDeclarations()) assert.deepEqual(aimsDeclarationFindings(d), [], d.id);
  const withRegistry = readDeclarations().filter((d) => d.agents?.registry).map((d) => d.id);
  // ap1-estate is the first one-click estate whose declaration is on master; its build made a registry agent.
  assert.deepEqual(withRegistry, ['ap1-estate', 'ap3-estate', 'faithnet', 'impact-agent']);
});

// ── spec 441 W6: the key service's own signed caller policy is the keyService input ──────────────────────────────────
import { sha256 as viemSha256, toBytes as viemToBytes } from 'viem';
import { privateKeyToAccount as pkToAccount, sign as signHash } from 'viem/accounts';

const POLICY_PK = `0x${'6c'.repeat(32)}` as const;
const POLICY_SIGNER = pkToAccount(POLICY_PK).address;
const b64u = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
async function policyJws(payload: Record<string, unknown>, pk: `0x${string}` = POLICY_PK): Promise<string> {
  const input = `${b64u({ alg: 'ES256K', typ: 'akcs-caller-policy+jws', kid: pkToAccount(pk).address })}.${b64u(payload)}`;
  const sig = await signHash({ hash: viemSha256(viemToBytes(input)), privateKey: pk });
  return `${input}.${Buffer.concat([Buffer.from(sig.r.slice(2), 'hex'), Buffer.from(sig.s.slice(2), 'hex')]).toString('base64url')}`;
}
const policyFor = (tenant: string, raw: string[], k7702: string[]) => ({
  type: 'akcs.caller-policy.v1', tenantId: tenant, issuedAt: '2026-12-04T11:00:00Z',
  rawDigestSigning: { keys: raw, derivedSigners: false }, eip7702AuthorizationSigning: { keys: k7702, derivedSigners: false },
});
const noKeyServiceAbsence = (name: string) => declared(name, (d) => { delete (d.aims!.absent as Record<string, unknown>).keyService; });
const faithnetTenant = (JSON.parse(readFileSync(join(ROOT, 'estates/faithnet.estate.json'), 'utf8')) as EstateDeclaration).kmsTenant ?? 'faithnet';

test('W6: the narrowed key service policy, signed by the pinned signer, clears raw-digest-signing (and only it)', async () => {
  const file = noKeyServiceAbsence('ks-narrow');
  const jws = await policyJws(policyFor(faithnetTenant, [], []));
  const s = await generateEstateStatement({ ...base, declarationFile: file, keyPolicy: { envelope: { signer: POLICY_SIGNER, jws }, ref: 'https://runtime.example/key-service/policy' }, policySigner: POLICY_SIGNER });
  assert.ok(!s.blockedBy.includes('raw-digest-signing'));
  assert.ok(s.blockedBy.includes('unaudited-generation'));
  const rec = s.facts.entries.find((e) => e.name === 'keyService')!;
  assert.equal(rec.kind, 'key-service-declaration');
  assert.equal(rec.attestation, 'signature');
});

test('W6 NEGATIVE TWIN: a policy where the runtime still reaches role keys with RAW/7702 holds the blocker', async () => {
  const file = noKeyServiceAbsence('ks-wide');
  const jws = await policyJws(policyFor(faithnetTenant, ['faithnet-relay', 'faithnet-interactions-session'], ['faithnet-relay']));
  const s = await generateEstateStatement({ ...base, declarationFile: file, keyPolicy: { envelope: { signer: POLICY_SIGNER, jws }, ref: 'f' }, policySigner: POLICY_SIGNER });
  assert.ok(s.blockedBy.includes('raw-digest-signing'));
});

test('W6: a policy not signed by the PINNED signer, for another tenant, with no pin, or beside a declared absence is refused', async () => {
  const file = noKeyServiceAbsence('ks-refused');
  const other = `0x${'7d'.repeat(32)}` as const;
  const forged = await policyJws(policyFor(faithnetTenant, [], []), other);
  await assert.rejects(gatherAimsInputs({ ...base, declarationFile: file, keyPolicy: { envelope: { signer: pkToAccount(other).address, jws: forged }, ref: 'f' }, policySigner: POLICY_SIGNER }), /not signed by the pinned policy signer/);
  const good = await policyJws(policyFor('someone-else', [], []));
  await assert.rejects(gatherAimsInputs({ ...base, declarationFile: file, keyPolicy: { envelope: { signer: POLICY_SIGNER, jws: good }, ref: 'f' }, policySigner: POLICY_SIGNER }), /for tenant someone-else/);
  await assert.rejects(gatherAimsInputs({ ...base, declarationFile: file, keyPolicy: { envelope: { signer: POLICY_SIGNER, jws: await policyJws(policyFor(faithnetTenant, [], [])) }, ref: 'f' } }), /no key-service policy signer is pinned/);
  await assert.rejects(gatherAimsInputs({ ...base, declarationFile: file }), /signed caller policy is required/);
  await assert.rejects(gatherAimsInputs({ ...base, declarationFile: 'estates/faithnet.estate.json', keyPolicy: { envelope: { signer: POLICY_SIGNER, jws: good }, ref: 'f' }, policySigner: POLICY_SIGNER }), /one mechanism per input/);
});

test('W6: the attestation verifier re-derives the value from the signed payload — an edited value is refused', async () => {
  const jws = await policyJws(policyFor(faithnetTenant, [], []));
  const v = attestationVerifier(ROOT, null, POLICY_SIGNER);
  const source = { kind: 'key-service-declaration' as const, ref: 'f', producedBy: 'x', at: NOW, attestation: { kind: 'signature' as const, signer: POLICY_SIGNER, jws } };
  assert.equal(await v({ value: { signsRawDigestForRoleKeys: false, signsEip7702AuthorizationForRoleKeys: false }, source }), true);
  assert.equal(await v({ value: { signsRawDigestForRoleKeys: false, signsEip7702AuthorizationForRoleKeys: true }, source }), false);
  assert.equal(await attestationVerifier(ROOT, null)({ value: { signsRawDigestForRoleKeys: false, signsEip7702AuthorizationForRoleKeys: false }, source }), false, 'no pin, no signature accepted');
});

test('W6: keyPolicyOptions — a declared absence reads nothing; otherwise the runtime\'s /key-service/policy, or the explicit source', async () => {
  const seen: string[] = [];
  const read = async (w: string) => { seen.push(w); return { signer: POLICY_SIGNER, jws: 'x.y.z' }; };
  const absentDecl = { aims: { absent: { keyService: 'not yet read: the key service is not deployed' } }, hosts: { runtime: 'https://rt.example', vault: '', edge: '', homeMcp: '' } };
  assert.deepEqual(await keyPolicyOptions({ declaration: absentDecl, read, pinned: POLICY_SIGNER }), { policySigner: POLICY_SIGNER });
  assert.deepEqual(seen, []);
  const live = { aims: { absent: {} }, hosts: absentDecl.hosts };
  const o = await keyPolicyOptions({ declaration: live, read, pinned: POLICY_SIGNER });
  assert.equal(o.keyPolicy?.ref, 'https://rt.example/key-service/policy');
  const viaRuntime = await keyPolicyOptions({ declaration: live, runtime: 'https://a2a.other/', read, pinned: POLICY_SIGNER });
  assert.equal(viaRuntime.keyPolicy?.ref, 'https://a2a.other/key-service/policy');
  const explicit = await keyPolicyOptions({ declaration: absentDecl, explicit: 'policy.json', read, pinned: POLICY_SIGNER });
  assert.equal(explicit.keyPolicy?.ref, 'policy.json', 'an explicit source is read (and then refused beside an absence by gatherAimsInputs)');
  assert.deepEqual(seen, ['https://rt.example/key-service/policy', 'https://a2a.other/key-service/policy', 'policy.json']);
});

test('operational keys come from the record: three distinct non-deployer keys and an explicit dev mode off clear them', async () => {
  const pinned = (await import('./estate-shape.mts')).deploymentRecord(JSON.parse(readFileSync(join(ROOT, 'estates/faithnet.estate.json'), 'utf8'))).file;
  const dep = JSON.parse(readFileSync(resolve(ROOT, pinned), 'utf8')) as Record<string, unknown>;
  const write = (name: string, over: Record<string, unknown>, drop: string[] = []) => {
    const d: Record<string, unknown> = { ...dep, ...over };
    for (const k of drop) delete d[k];
    const f = join(tmp, `${name}.deployment.json`);
    writeFileSync(f, JSON.stringify(d));
    return relative(ROOT, f);
  };
  const keys = { bundlerSigner: `0x${'a1'.repeat(20)}`, sessionIssuer: `0x${'b2'.repeat(20)}`, verifyingSigner: `0x${'c3'.repeat(20)}` };
  const clear = await generateEstateStatement({ ...base, declarationFile: 'estates/faithnet.estate.json', deploymentFile: write('keys-off', { ...keys, paymasterDevMode: false }) });
  assert.ok(!clear.blockedBy.includes('operational-keys'));
  // NEGATIVE TWIN: the same keys, but a record that does not say dev mode is off — absent is never a clearing value.
  const silent = await generateEstateStatement({ ...base, declarationFile: 'estates/faithnet.estate.json', deploymentFile: write('keys-silent', keys, ['paymasterDevMode']) });
  assert.deepEqual(silent.blockedDetail['operational-keys'], ['paymaster-dev-mode']);
  // NEGATIVE TWIN: a key that is the deployer is named.
  const deployer = await generateEstateStatement({ ...base, declarationFile: 'estates/faithnet.estate.json', deploymentFile: write('keys-deployer', { ...keys, bundlerSigner: dep.deployer, paymasterDevMode: false }) });
  assert.deepEqual(deployer.blockedDetail['operational-keys'], ['operational-key-is-deployer']);
});

test('the adapter census clears missing-adapter only when green, fresh and about this estate (spec 450 condition 6)', async () => {
  const { runtimeOf } = await import('./lib/estate-hosts.mts');
  const d = JSON.parse(readFileSync(join(ROOT, 'estates/faithnet.estate.json'), 'utf8')) as EstateDeclaration;
  const census = (name: string, over: Record<string, unknown> = {}) => {
    const f = join(tmp, `census-${name}.json`);
    writeFileSync(f, JSON.stringify({
      kind: 'ap.aims-adapter-census.v1', estate: 'faithnet', runtime: runtimeOf(d), at: '2026-12-04T11:00:00.000Z', result: 'green',
      policy: 'refuse', missingAdapters: [], definitions: [], adapterSecurity: { ok: true, failures: [], adapters: [] },
      twins: [{ name: 'policy report', refused: true }], failures: [], ...over,
    }));
    return relative(ROOT, f);
  };
  const run = async (c: string) => {
    const notes: string[] = [];
    const s = await generateEstateStatement({ ...base, declarationFile: 'estates/faithnet.estate.json', census: c, note: (l) => notes.push(l) });
    return { s, notes };
  };
  // green and empty: the blocker is gone, the fact names the gate
  const green = await run(census('green'));
  assert.ok(!green.s.blockedBy.includes('missing-adapter'));
  assert.equal(green.s.facts.entries.find((e) => e.name === 'missingAdapters')?.kind, 'gate');
  // green but naming acts: the blocker names them (never a pass)
  const named = await run(census('named', { missingAdapters: ['messaging.direct.send'] }));
  assert.deepEqual(named.s.blockedDetail['missing-adapter'], ['messaging.direct.send']);
  // NEGATIVE TWINS: red, stale, another estate's runtime — each leaves the declared absence standing, and says why
  for (const [name, over, why] of [
    ['red', { result: 'red', failures: ["the runtime loads playbooks under missingAdapter \"report\""] }, /red/],
    ['stale', { at: '2026-11-20T00:00:00.000Z' }, /older than 7 days/],
    ['other', { runtime: 'https://a2a.elsewhere.example' }, /not of faithnet/],
  ] as const) {
    const r = await run(census(name, over));
    assert.ok(r.s.blockedBy.includes('missing-adapter'), name);
    assert.match(r.s.blockedDetail['missing-adapter']![0]!, /^not-available: /, name);
    assert.match(r.notes.join('\n'), why, name);
  }
  // NEGATIVE TWIN: a census edited after it was read fails its attestation
  const f = census('edited');
  const { inputs, subject } = await gatherAimsInputs({ ...base, declarationFile: 'estates/faithnet.estate.json', census: f });
  writeFileSync(join(ROOT, f), readFileSync(join(ROOT, f), 'utf8').replace('"refuse"', '"refuse" '));
  await assert.rejects(generateAimsConformanceStatement(inputs, { subject, now: NOW, verifyAttestation: attestationVerifier(ROOT, chain()) }), /missingAdapters: the producer attestation/);
});
