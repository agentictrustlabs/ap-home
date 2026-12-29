// The direct arrangement as the builder stages it (Ring 0 spec 465 §6.2.3; decision register K44, K56): the signer
// Worker's callers at the shared key service, its settings, the release signer's record, and the one step that moves
// an estate there and back. Every plan is checked against the parser of the part that will read it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { joinRules, readWorkerSettings, rulesFileOf, splitRules } from '../lib/estate-rules.mts';
import { spawnSync } from 'node:child_process';
import {
  DIRECT_CUSTODY, ESTATE_DIRECT_STEPS, ESTATE_DIRECT_STEP_EFFECTS, RELEASE_HOST_FILES, SIGNER_SECRETS, jwkThumbprint, keyServiceInstall, newReleaseRecord, parsePublicationKeyState, parseReleaseRecord, parseSignerKmsState,
  publicationKeyCommands, publicationKeyName, publicationKeyWork, releaseConfigOf, releaseHostConfig, releaseRowOf, initialDirectRecord, routedRecord, sameReleaseSigner, withPublicationKeys, signerCallerCommands, signerCallerPlan, signerCallerWork, signerConfigOf, signerNames, signerWorkerConfig, accountEmailBinding, withReleaseRow,
  type SignerFacts, type SignerKmsState,
} from './estate-direct-signing.mts';
import { defaultMailboxAudience, issuanceWorkerConfigs, parseIssuanceRecord, routeAuthorityConfig, stationAuthorityOf, type EstateIssuanceRecord, type IssuanceFacts, type IssuanceWorkerFacts } from './estate-issuance-steps.mts';
import { issuerHostPlan, parseOperatorIssuerPins } from './estate-issuer-steps.mts';
import { issuerHostConfigured, routeIssuerPublication, stageIssuerHost } from './estate-membership.mts';
import { issuanceApproverNames } from './kms.mts';
import { estateSignerConfig } from '../../apps/agent-runtime/src/evidence/estate-signer.ts';
import { releaseKeyId, releaseSignerConfig } from '../../apps/agent-runtime/src/evidence/release-signer.ts';
import { buildIssuanceStanding } from '../../apps/agent-runtime/src/evidence/issuance-standing.ts';
import { estateCredentialRowsAt } from '../../apps/agent-runtime/src/estate-credential-types.ts';
import { estateIssuerFacet } from '../../apps/shared/src/estate-issuer.ts';

const hex = (c: string, n = 40) => '0x' + c.repeat(n);
const sha = (c: string) => c.repeat(64);
const jwk = (c: string) => ({ kty: 'EC' as const, crv: 'P-256' as const, x: c.repeat(43), y: 'y'.repeat(43) });
const ESTATE = 'hope', HOME = 'https://home.hope.example', CHAIN = 3434, TENANT = 'hope-issuer-v1';
const agent = hex('1'), actor = hex('2'), keyA = hex('a');
const enforcers = { delegationManager: hex('3'), digestBinding: hex('4'), allowedMethods: hex('5'), allowedTargets: hex('6'), timestamp: hex('7'), value: hex('8') };
// The shared key service's two authorities: the release signer's.
const evidence = { issuer: 'https://issuance-evidence.example', audience: 'key-service-issuance' };
const revisionEvidence = { issuer: 'https://revision-evidence.example', audience: 'key-service-revision' };
const keys = { 'es256-vc-jose': { akcsKeyId: '01a2ae10-eaa3-7821-92d7-cc25420dd26a', publicKeyJwk: jwk('a') }, 'es256-sd-jwt': { akcsKeyId: '01a2ae10-ed9f-7d81-a3f0-66fd32164125', publicKeyJwk: jwk('b') },
  revision: { akcsKeyId: '01a2ae10-f128-7ee1-8728-f17b88974107', publicKeyJwk: jwk('r') } };
const RELEASE_VPC = '77777777-2222-4333-8444-555555555555';
const managed = (name: string, c: string) => ({ keyUrl: `https://kv-test-ab.vault.azure.net/keys/${name}/${c.repeat(32)}`, clientId: '9a959fc7-0f3e-4fdf-bccb-facba6c946a0', publicKeyJwk: jwk(c) });
const releasePins = { vpcServiceId: RELEASE_VPC, evidence: managed('evidence', 'e'), revision: managed('revision', 'f') };
const operatorJson = { observerId: 'eip155:3431798:' + hex('b'), commonsEpoch: 'ep_commons', predicate: hex('5', 64), accreditation: { uid: hex('6', 64), chainId: CHAIN }, rootDigest: hex('7', 64),
  commonsFinalityUrl: 'https://finality.commons.example', observerUrl: 'https://observer.example', townFinalityService: 'town-finality', accreditationService: 'town-accreditation',
  publication: { vpcServiceId: '11111111-2222-4333-8444-555555555555', evidence: revisionEvidence, keys },
  issuance: { vpcServiceId: '99999999-2222-4333-8444-555555555555', evidence },
  direct: { tenantId: TENANT, release: releasePins } };
const operator = parseOperatorIssuerPins(JSON.stringify(operatorJson));
const facet = (suite: 'es256-vc-jose' | 'es256-sd-jwt') => ({ suite, akcsKeyId: keys[suite].akcsKeyId, attestation: hex('9', 64),
  document: { facet: estateIssuerFacet({ homeOrigin: 'https://home.example', agent, estate: ESTATE, suite, publicKeyJwk: keys[suite].publicKeyJwk, validFrom: '2026-12-01T00:00:00.000Z' }), facetHash: hex('8', 64), signature: '0x01' } });
const issuer = { type: 'ap.estate-issuer.v1', statusMode: 'vault', agent, chainId: CHAIN, attestationRegistry: hex('d'), facets: [facet('es256-vc-jose'), facet('es256-sd-jwt')] };
const types = estateCredentialRowsAt(HOME).map((row) => ({ typeId: row.typeId, ...row.profile(HOME).pins }));
const FACETS = ['issuer-key:vc-jose:hope-connect-1', 'issuer-key:sd-jwt:hope-connect-1'] as const, PUBLICATION = 'issuer-publication:hope-connect-1';
const built = buildIssuanceStanding({ issuer: agent as never, approver: keyA as never, homeOrigin: HOME, issuerKeyId: FACETS[0], audience: evidence.audience, chainId: CHAIN,
  delegationManager: enforcers.delegationManager as never, enforcers: enforcers as never });
const wire = JSON.parse(JSON.stringify(built.standing, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))) as Record<string, unknown>;
const NOW = Math.floor(Date.now() / 1000);
const record: EstateIssuanceRecord = { type: 'ap.estate-issuance.v1', estate: ESTATE,
  approver: { keyId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', address: keyA, ...(() => { const n = issuanceApproverNames(ESTATE); return { keyName: n.key, purpose: n.purpose, caller: n.subject }; })() },
  callers: { validFrom: NOW - 300, expiresAt: NOW + 90 * 86_400 },
  standing: { wire, standingHash: built.standingHash, approver: built.pins.approver, validUntil: built.validUntil },
  mailbox: { publicKeyJwk: jwk('m'), audience: defaultMailboxAudience(ESTATE), signer: 'worker-key' } };
const facts: IssuanceFacts = { estate: ESTATE, homeOrigin: HOME, chainId: CHAIN, tenantId: ESTATE, enforcers, issuer, actor, types, record, evidence, issuerCallerSha256: sha('c') };
const hostFacts = { estate: ESTATE, estateName: 'Hope', homeOrigin: HOME, chainId: CHAIN, descriptorEpoch: 'ep_0123456789abcdef', resolver: hex('2'), entryPoint: hex('e'), issuer: issuer as never, operator,
  tokens: { callerSha256: sha('a'), operatorSha256: sha('b'), senderSha256: sha('c'), publicationSha256: sha('d'), approverSha256: sha('e') }, vault: 'hope-vault', runtime: 'hope-runtime' };
const release = newReleaseRecord(RELEASE_VPC, { ...evidence, managed: releasePins.evidence }, { ...revisionEvidence, managed: releasePins.revision });
const signerFacts = (): SignerFacts => ({ estate: ESTATE, kmsBaseUrl: 'https://kms.example', tenantId: TENANT,
  authorityPins: stationAuthorityOf(facts, { issuance: operator.issuance! }, sha('f')).authority.pins as never,
  publication: issuerHostPlan({ ...hostFacts, signerService: signerNames(ESTATE).worker }).station.publication as never,
  release, callers: record.callers!, issueCallerSha256: sha('f'), publicationCallerSha256: sha('d') });
const k = { signingKey: '/k', kid: 'kid', issuer: 'https://issuer.example', audience: 'aud', tokenTtlSecs: 60, config: '/etc/akcs/config.toml', envFile: '/etc/akcs/env', resourceGroup: 'rg', vm: 'vm' } as never;

test('the direct steps are run by name only and each says what it changes', () => {
  assert.deepEqual([...ESTATE_DIRECT_STEPS], ['release-signer', 'publication-keys', 'issuance-signer', 'signing-route']);
  for (const step of ESTATE_DIRECT_STEPS) assert.ok(ESTATE_DIRECT_STEP_EFFECTS[step].reads && ESTATE_DIRECT_STEP_EFFECTS[step].changes);
  const run = readFileSync('scripts/estate-oneclick/run.mts', 'utf8');
  for (const step of ESTATE_DIRECT_STEPS) assert.match(run, new RegExp(`^  '${step}': \\{$`, 'm'), step);
  assert.match(run, /const ISSUER_ONLY: readonly string\[\] = \[.*\.\.\.ESTATE_DIRECT_STEPS/);
  // The signer's secrets are its own five; none is another Worker's custody entry.
  assert.deepEqual(SIGNER_SECRETS.map(([secret]) => secret), ['RPC_URL', 'AKCS_ISSUE_TOKEN', 'AKCS_STATUS_TOKEN', 'AKCS_REVISION_TOKEN', 'RELEASE_TOKEN']);
  assert.equal(new Set(Object.values(DIRECT_CUSTODY)).size, 6);
  // The release signer is the operator's process: the build deploys no Worker for it and keeps no key of it.
  assert.doesNotMatch(run, /release-signer-worker|wrangler\.release-signer|RELEASE_EVIDENCE_PRIVATE_JWK|RELEASE_SIGNER_CUSTODY_FILE/);
  assert.doesNotMatch(readFileSync('scripts/estate-oneclick/estate-direct-signing.mts', 'utf8'), /PRIVATE_JWK|generateKeyPair/);
});

test('three callers at the shared key service, each for one signing purpose and this estate’s key purposes; the revision caller is dedicated', () => {
  const plan = signerCallerPlan({ estate: ESTATE, tenantId: TENANT, facets: FACETS, publicationKeyId: PUBLICATION });
  assert.deepEqual(plan.map((c) => [c.role, c.subject, c.signing, c.purposes, c.evidence]), [
    ['issue', 'hope-signer-issue', 'ES256_ISSUE_SHA256', [FACETS[0]], true],
    ['status', 'hope-signer-status', 'ES256_STATUS_SHA256', [...FACETS], false],
    ['revision', 'hope-signer-revision', 'ES256_STATUS_REVISION_SHA256', [PUBLICATION], false]]);
  assert.deepEqual(plan[2]!.audiences, [PUBLICATION]);
  const withAccreditors = signerCallerPlan({ estate: ESTATE, tenantId: TENANT, facets: FACETS, publicationKeyId: PUBLICATION, accreditors: { tenant: 'ap1-accreditors-v1', purposes: ['issuer-key:vc-jose:root-1'] } });
  assert.deepEqual(withAccreditors[3], { role: 'accreditor', tenant: 'ap1-accreditors-v1', subject: 'hope-signer-accreditor', purposes: ['issuer-key:vc-jose:root-1'], audiences: ['issuer-key:vc-jose:root-1'], signing: 'ES256_STATUS_SHA256', evidence: false });
  assert.throws(() => signerCallerPlan({ estate: ESTATE, tenantId: TENANT, facets: FACETS, publicationKeyId: PUBLICATION, accreditors: { tenant: TENANT, purposes: ['issuer-key:vc-jose:root-1'] } }), /accreditors/);
  assert.throws(() => signerCallerPlan({ estate: ESTATE, tenantId: TENANT, facets: FACETS, publicationKeyId: PUBLICATION, accreditors: { tenant: 'ap1-accreditors-v1', purposes: [FACETS[0]] } }), /accreditors/);
  assert.throws(() => signerCallerPlan({ estate: ESTATE, tenantId: TENANT, facets: [FACETS[0], FACETS[0]], publicationKeyId: PUBLICATION }), /malformed/);
  assert.throws(() => signerCallerPlan({ estate: ESTATE, tenantId: TENANT, facets: FACETS, publicationKeyId: FACETS[0] }), /malformed/);

  const c = signerCallerCommands(k, plan, Object.values(keys).map((x) => x.akcsKeyId));
  assert.match(c.bind.issue, /bind-caller --tenant-id hope-issuer-v1 .* --subject hope-signer-issue .* --operations key-public-key,key-sign --purposes issuer-key:vc-jose:hope-connect-1 --audiences issuer-key:vc-jose:hope-connect-1 .* --signing-purposes ES256_ISSUE_SHA256 --require-authority-evidence/);
  assert.doesNotMatch(c.bind.status, /require-authority-evidence/);
  assert.match(c.bind.revision, /--purposes issuer-publication:hope-connect-1 --audiences issuer-publication:hope-connect-1 .* --signing-purposes ES256_STATUS_REVISION_SHA256 2>/);
  // No command names RAW_32_BYTE_DIGEST, a wildcard or another purpose.
  for (const text of Object.values(c.bind)) assert.doesNotMatch(text, /RAW_32|EIP712|\*|ES256_SHA256\b/);
});

test('the key service’s state against the plan: absent callers are bound, a caller that is not exactly the plan stops the step', { skip: spawnSync('python3', ['--version']).status !== 0 }, () => {
  const plan = signerCallerPlan({ estate: ESTATE, tenantId: TENANT, facets: FACETS, publicationKeyId: PUBLICATION });
  const ids = { jose: keys['es256-vc-jose'].akcsKeyId, sdJwt: keys['es256-sd-jwt'].akcsKeyId, revision: keys.revision.akcsKeyId };
  const c = signerCallerCommands(k, plan, Object.values(ids));
  // The status program, run on what the key service prints.
  const program = /python3 -c '([\s\S]*)'$/.exec(c.status)![1]!;
  const caller = (subject: string, signing: string[], purposes: string[]) => ({ subject, status: 'ACTIVE', operations: ['key-public-key', 'key-sign'], purposes, signingPurposes: signing, callerId: 'x', tokenSecret: 'never printed' });
  const status = { tenants: [
    { tenantId: TENANT, name: 'hope issuer', status: 'ACTIVE', keys: [{ keyId: ids.jose, name: 'a', purpose: FACETS[0] }, { keyId: ids.sdJwt, name: 'b', purpose: FACETS[1] }, { keyId: ids.revision, name: 'c', purpose: PUBLICATION }, { keyId: 'other', name: 'd', purpose: 'relay' }],
      callers: [caller('hope-signer-status', ['ES256_STATUS_SHA256'], [...FACETS]), caller('hope-issuer-v1-bitstring', ['ES256_STATUS_SHA256'], [FACETS[0]])] },
    { tenantId: 'other', name: 'other', status: 'ACTIVE', keys: [], callers: [caller('hope-signer-issue', ['ES256_ISSUE_SHA256'], [FACETS[0]])] }] };
  const out = spawnSync('python3', ['-c', program], { input: JSON.stringify(status), encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.doesNotMatch(out.stdout, /never printed|relay|bitstring/);
  const st = parseSignerKmsState(out.stdout);
  assert.deepEqual(st.keys, { [ids.jose]: FACETS[0], [ids.sdJwt]: FACETS[1], [ids.revision]: PUBLICATION });
  // Only this tenant's callers are read: the same subject in another tenant is not this plan's.
  assert.deepEqual(signerCallerWork(st, plan, ids, { facets: FACETS, publicationKeyId: PUBLICATION }), { absent: ['issue', 'revision'] });
  const work = (change: (s: SignerKmsState) => void) => { const s = structuredClone(st); change(s); return () => signerCallerWork(s, plan, ids, { facets: FACETS, publicationKeyId: PUBLICATION }); };
  assert.throws(work((s) => { s.callers[0]!.signing = ['ES256_STATUS_SHA256', 'ES256_ISSUE_SHA256']; }), /not exactly this plan/);
  assert.throws(work((s) => { s.callers[0]!.purposes = [...FACETS, PUBLICATION]; }), /not exactly this plan/);
  assert.throws(work((s) => { s.callers[0]!.operations = ['*']; }), /not exactly this plan/);
  assert.throws(work((s) => { s.callers[0]!.status = 'DISABLED'; }), /not exactly this plan/);
  assert.throws(work((s) => { s.tenants[TENANT] = 'DISABLED'; }), /no active tenant/);
  assert.throws(work((s) => { delete s.keys[ids.revision]; }), /does not hold the estate's three status keys/);
  assert.throws(work((s) => { s.keys[ids.sdJwt] = FACETS[0]; }), /does not hold/);
  assert.throws(() => parseSignerKmsState('nothing'), /printed no status/);
});

test('the signer’s settings: one configuration its Worker parses, on the shared key service’s tenant, with no managed key and no listener', () => {
  const f = signerFacts();
  const config = signerConfigOf(f);
  const parsed = estateSignerConfig(JSON.stringify(config));
  assert.equal(parsed.issue.tenantId, TENANT);
  assert.equal(parsed.publication.pins.tenantId, TENANT);
  assert.deepEqual(parsed.issue.evidence, evidence);
  assert.deepEqual(parsed.publication.pins.evidence, revisionEvidence);
  assert.deepEqual(parsed.callers.issue, { tokenHash: sha('f'), ...record.callers! });   // seconds, as the Worker reads them
  assert.deepEqual(parsed.callers.publication.tokenHash, sha('d'));
  assert.doesNotMatch(JSON.stringify(config), /managed|keyUrl|listener|baseUrl":"<|127\.0\.0\.1/);
  // With accreditors: their tenant, entries and one window per status Worker.
  const acc = { tenant: 'ap1-accreditors-v1', maxPerHour: 4, entries: [{ account: 'eip155:3434:' + hex('a'), keyId: 'acc-key-a', role: 'root-status' }], callerSha256: [sha('1'), sha('2')] };
  const withAcc = estateSignerConfig(JSON.stringify(signerConfigOf({ ...f, accreditors: acc })));
  assert.equal(withAcc.callers.accreditors.length, 2);
  assert.equal(withAcc.accreditors!.tenant, 'ap1-accreditors-v1');
  // The pins must already name the release signer's two authorities, and the tokens are distinct.
  assert.throws(() => signerConfigOf({ ...f, release: { ...release, evidence: { ...release.evidence, audience: 'another' } } }), /issuance evidence/);
  assert.throws(() => signerConfigOf({ ...f, release: { ...release, revision: { ...release.revision, issuer: 'https://another.example' } } }), /revision evidence/);
  assert.throws(() => signerConfigOf({ ...f, publicationCallerSha256: sha('f') }), /distinct/);
  assert.throws(() => signerConfigOf({ ...f, accreditors: { ...acc, callerSha256: [sha('d')] } }), /distinct/);
  assert.throws(() => signerConfigOf({ ...f, tenantId: 'another-tenant' }), /another estate or tenant/);
  assert.throws(() => signerConfigOf({ ...f, callers: { validFrom: NOW * 1000, expiresAt: (NOW + 60) * 1000 } }), /Unix seconds/);

  const toml = signerWorkerConfig({ estate: ESTATE, template: readFileSync('apps/agent-runtime/wrangler.estate-signer.toml', 'utf8'), config, townFinalityService: 'town-finality', releaseVpcServiceId: RELEASE_VPC, townEpoch: 'ep_0123456789abcdef', publicFetch: true });
  assert.match(toml, /^name = "hope-issuance-signer"$/m);
  assert.match(toml, /^workers_dev = false$/m);
  assert.match(toml, /^routes = \[\]$/m);
  assert.match(toml, /\[\[vpc_services\]\]\nbinding = "RELEASE_SIGNER"\nservice_id = "77777777-2222-4333-8444-555555555555"\n/);
  assert.match(toml, /\[\[services\]\]\nbinding = "TOWN_FINALITY"\nservice = "town-finality"\n/);
  assert.match(toml, /\[\[durable_objects\.bindings\]\]\nname = "SIGNER_STATION"\nclass_name = "EstateSignerStation"\n/);
  assert.doesNotMatch(toml, /replace-|"d"\s*:|Bearer |127\.0\.0\.1|\[\[vpc_services\]\][\s\S]*\[\[vpc_services\]\]/);
  const vars = Object.fromEntries([...toml.matchAll(/^([A-Z_]+) = (?:'(.*)'|"(.*)")$/gm)].map((m) => [m[1], m[2] ?? m[3]]));
  assert.deepEqual(Object.keys(vars), ['SIGNER_CONFIG', 'TOWN_EPOCH']);
  assert.deepEqual(estateSignerConfig(vars.SIGNER_CONFIG).publication.pins.keyId, keys.revision.akcsKeyId);
});

test('an estate with many credential types is written and read back whole: no size limit', () => {
  const config = signerConfigOf(signerFacts()) as ReturnType<typeof signerConfigOf> & { issue: { types: { credentialType: string }[] } };
  const [type] = config.issue.types;
  config.issue.types = Array.from({ length: 40 }, (_, i) => ({ ...type!, credentialType: `urn:ap:EstateType${i}` }));
  const file = signerNames(ESTATE).file, whole = `name = "x"\n\n[vars]\nSIGNER_CONFIG = '${JSON.stringify(config)}'\nTOWN_EPOCH = "e"\n`;
  const { settings, rules } = splitRules(whole, file);
  assert.ok(rules.length > 15_000 && !settings.includes('SIGNER_CONFIG') && settings.endsWith(`"#estate-rules" = "./estate-rules/${ESTATE}.signer.json"\n`));
  assert.equal(joinRules(settings, rules), whole);
  assert.throws(() => joinRules(whole, rules), /stated as a Worker variable/);
  assert.throws(() => joinRules(whole.replace(/^SIGNER_CONFIG.*\n/m, ''), rules), /does not name a rules file/);
  assert.throws(() => joinRules(settings, '{"OTHER":1}'), /unknown rule/);
});

test('every committed credential Worker names its own rules file, and no rule is a variable', () => {
  const dir = 'apps/agent-runtime/', files = readdirSync(dir).filter((f) => /^wrangler\..+-issuance-(signer|authority|approver)\.toml$/.test(f));
  assert.ok(files.length >= 9);
  for (const f of files) {
    const { alias } = rulesFileOf(dir + f);
    assert.ok(readFileSync(dir + f, 'utf8').includes(`"#estate-rules" = "${alias}"`), f);
    assert.ok(readWorkerSettings(dir + f).includes(f.includes('-signer') ? 'SIGNER_CONFIG' : 'AUTHORITY_CONFIG'), f);
  }
  assert.equal(readdirSync(dir + 'estate-rules').length, files.length);
});

test('the release signer’s record: public, one row per estate, and its process parses the configuration made from it', async () => {
  const f = signerFacts();
  const signed = estateCredentialRowsAt(HOME).map((r) => r.signedType);
  const row = releaseRowOf(f, sha('9'), signed);
  assert.deepEqual(row, { estate: ESTATE, tokenHash: sha('9'), validFrom: record.callers!.validFrom, expiresAt: record.callers!.expiresAt,
    issuance: { subject: agent, issuerKeyId: FACETS[0], credentialTypes: signed },
    revision: { tenantId: TENANT, keyId: keys.revision.akcsKeyId, publicationKeyId: PUBLICATION, issuer: 'eip155:3434:' + agent } });
  const one = withReleaseRow(release, row);
  assert.deepEqual(withReleaseRow(one, row), one);                       // again: the same record
  assert.equal(withReleaseRow(one, { ...row, tokenHash: sha('8') }).estates.length, 1);   // a new token replaces the row
  const config = releaseSignerConfig(releaseConfigOf(one));
  assert.equal(config.estates[0]!.revision.tenantId, TENANT);
  // Another estate cannot take this estate's facet, publication key, revision key or token.
  const other = { ...row, estate: 'other', tokenHash: sha('7'), issuance: { ...row.issuance, subject: hex('9'), issuerKeyId: 'issuer-key:vc-jose:other-connect-1' },
    revision: { tenantId: 'other-issuer-v1', keyId: '01a2ae10-f128-7ee1-8728-f17b88974108', publicationKeyId: 'issuer-publication:other-connect-1', issuer: 'eip155:3434:' + hex('9') } };
  assert.equal(releaseSignerConfig(releaseConfigOf(withReleaseRow(one, other))).estates.length, 2);
  for (const clash of [{ tokenHash: row.tokenHash }, { issuance: { ...other.issuance, issuerKeyId: FACETS[0] } }, { revision: { ...other.revision, publicationKeyId: PUBLICATION } }, { revision: { ...other.revision, tenantId: TENANT, keyId: keys.revision.akcsKeyId } }])
    assert.throws(() => withReleaseRow(one, { ...other, ...clash }), /another estate's row/);
  assert.throws(() => parseReleaseRecord(JSON.stringify({ ...one, evidence: { ...one.evidence, managed: { ...one.evidence.managed, publicKeyJwk: { ...jwk('e'), d: 'private' } } } })), /managed P-256 key/);
  assert.throws(() => parseReleaseRecord(JSON.stringify({ ...one, evidence: { ...one.evidence, managed: { ...one.evidence.managed, keyUrl: 'https://kv-test-ab.vault.azure.net/keys/evidence' } } })), /managed P-256 key/);   // a version is pinned
  assert.throws(() => newReleaseRecord(RELEASE_VPC, { ...evidence, managed: releasePins.evidence }, { ...evidence, managed: releasePins.revision }), /distinct/);
  assert.throws(() => newReleaseRecord(RELEASE_VPC, { ...evidence, managed: releasePins.evidence }, { ...revisionEvidence, managed: releasePins.evidence }), /distinct/);
  assert.throws(() => newReleaseRecord('issuance-release', { ...evidence, managed: releasePins.evidence }, { ...revisionEvidence, managed: releasePins.revision }), /another shape/);
  assert.equal(sameReleaseSigner(one, RELEASE_VPC, { ...evidence, managed: releasePins.evidence }, { ...revisionEvidence, managed: releasePins.revision }), true);
  assert.equal(sameReleaseSigner(one, RELEASE_VPC, { ...evidence, managed: managed('evidence', 'd') }, { ...revisionEvidence, managed: releasePins.revision }), false);
  assert.equal(sameReleaseSigner(one, '88888888-2222-4333-8444-555555555555', { ...evidence, managed: releasePins.evidence }, { ...revisionEvidence, managed: releasePins.revision }), false);

  // The file the operator's host reads: the two authorities with their managed keys, and the rows. No Worker, no key.
  const host = releaseHostConfig(withReleaseRow(one, other));
  assert.deepEqual(Object.keys(host), ['evidence', 'revision', 'estates']);
  assert.deepEqual(host.evidence, { ...evidence, managed: releasePins.evidence });
  assert.deepEqual(host.estates.map((e) => e.estate), ['hope', 'other']);
  assert.doesNotMatch(JSON.stringify(host), /"d"|token"|vpcServiceId/);
  // A second estate is one more row of the same file: the authorities, keys and network service do not change.
  assert.deepEqual([releaseHostConfig(one).evidence, releaseHostConfig(one).revision], [host.evidence, host.revision]);
  assert.deepEqual(RELEASE_HOST_FILES, { host: 'release.json', keyService: 'key-service.json' });

  // What the operator installs on the key service: public, the key ids the process puts in its tokens, and for each
  // key the tenants of the rows and no other (faithkms ADR-0014).
  const install = keyServiceInstall(withReleaseRow(one, other));
  assert.equal(install.authorityEvidence.addToJwks.kid, await releaseKeyId(jwk('e')));
  assert.equal(install.revisionEvidence.jwks.keys[0]!.kid, await releaseKeyId(jwk('f')));
  assert.equal(jwkThumbprint(jwk('e')), install.authorityEvidence.addToJwks.kid);
  assert.deepEqual([install.authorityEvidence.issuer, install.revisionEvidence.audience], [evidence.issuer, revisionEvidence.audience]);
  assert.deepEqual(install.authorityEvidence.keyTenants, { [jwkThumbprint(jwk('e'))]: ['hope-issuer-v1', 'other-issuer-v1'] });
  assert.deepEqual(install.revisionEvidence.keyTenants, { [jwkThumbprint(jwk('f'))]: ['hope-issuer-v1', 'other-issuer-v1'] });
  assert.match(install.toml, new RegExp(`^\\[authority_evidence\\.key_tenants\\]\\n"${jwkThumbprint(jwk('e'))}" = \\["hope-issuer-v1", "other-issuer-v1"\\]$`, 'm'));
  assert.match(install.toml, new RegExp(`^\\[revision_evidence\\.key_tenants\\]\\n"${jwkThumbprint(jwk('f'))}" = \\["hope-issuer-v1", "other-issuer-v1"\\]$`, 'm'));
  assert.match(install.toml, /^leeway_secs = 0$/m);
  // With no row there is no tenant to list, and the text says not to install an unlisted key.
  assert.doesNotMatch(keyServiceInstall(release).toml, /^\[(authority|revision)_evidence\.key_tenants\]/m);
  assert.match(keyServiceInstall(release).toml, /an unlisted key is accepted for every tenant/);
  assert.doesNotMatch(JSON.stringify(install), /"d"/);
});

test('a new estate’s revision key: made only when absent, never an issuing key, and the pins take the three keys', { skip: spawnSync('python3', ['--version']).status !== 0 }, () => {
  const shape = { estate: ESTATE, tenantId: TENANT, facets: FACETS, publicationKeyId: PUBLICATION };
  const c = publicationKeyCommands(k, shape);
  assert.equal(publicationKeyName(ESTATE), 'hope-issuer-publication');
  assert.match(c.create, / create-key --tenant-id hope-issuer-v1 --name hope-issuer-publication --kind SIGNING --algorithm P256 --purpose issuer-publication:hope-connect-1 /);
  assert.doesNotMatch(c.create, /issuer-key:|bind-caller|mint/);
  assert.throws(() => publicationKeyCommands(k, { ...shape, publicationKeyId: 'issuer-key:vc-jose:hope-connect-1' }), /malformed/);
  // The status program, run over a key service status: this tenant's keys by purpose, no other tenant's.
  const program = /python3 -c '([\s\S]*)'$/.exec(c.status)![1]!;
  const status = (revision: string[]) => JSON.stringify({ tenants: [
    { tenantId: TENANT, status: 'ACTIVE', keys: [{ keyId: keys['es256-vc-jose'].akcsKeyId, purpose: FACETS[0] }, { keyId: keys['es256-sd-jwt'].akcsKeyId, purpose: FACETS[1] }, ...revision.map((keyId) => ({ keyId, purpose: PUBLICATION }))] },
    { tenantId: 'other-issuer-v1', status: 'ACTIVE', keys: [{ keyId: '01a2ae10-f128-7ee1-8728-f17b88974999', purpose: PUBLICATION }] }] });
  const state = (revision: string[]) => parsePublicationKeyState(spawnSync('python3', ['-c', program], { input: status(revision), encoding: 'utf8' }).stdout);
  const want = { ...shape, declared: { jose: keys['es256-vc-jose'].akcsKeyId, sdJwt: keys['es256-sd-jwt'].akcsKeyId } };
  assert.deepEqual(publicationKeyWork(state([]), want), { jose: keys['es256-vc-jose'].akcsKeyId, sdJwt: keys['es256-sd-jwt'].akcsKeyId });          // to be made
  assert.deepEqual(publicationKeyWork(state([keys.revision.akcsKeyId]), want).revision, keys.revision.akcsKeyId);                                  // there: nothing is made
  assert.throws(() => publicationKeyWork(state([keys.revision.akcsKeyId, '01a2ae10-f128-7ee1-8728-f17b88974108']), want), /more than one key/);
  assert.throws(() => publicationKeyWork(state([]), { ...want, declared: { ...want.declared, jose: '01a2ae10-f128-7ee1-8728-f17b88974108' } }), /run the issuer step first/);
  assert.throws(() => publicationKeyWork({ tenant: null, keys: {} }, want), /no active tenant/);

  // The pins: a stand-in is replaced and unmarked; an operator's own keys are never replaced by others.
  const { keys: _k, ...publication } = operatorJson.publication;
  const standIn = JSON.stringify({ ...operatorJson, publication: { ...publication, keys: { ...keys, revision: { akcsKeyId: 'dry-revision', publicKeyJwk: jwk('z') } } }, placeholders: ['publication.keys', 'observerUrl'] });
  const written = withPublicationKeys(standIn, keys);
  assert.deepEqual(parseOperatorIssuerPins(written).publication.keys, keys);
  assert.deepEqual(parseOperatorIssuerPins(written).placeholders, ['observerUrl']);
  assert.equal(withPublicationKeys(written, keys), written);                                         // again: the same file
  assert.equal(JSON.parse(withPublicationKeys(JSON.stringify({ ...operatorJson, placeholders: ['publication.keys'] }), keys)).placeholders, undefined);
  assert.throws(() => withPublicationKeys(JSON.stringify(operatorJson), { ...keys, revision: { akcsKeyId: '01a2ae10-f128-7ee1-8728-f17b88974108', publicKeyJwk: jwk('q') } }), /already name other status keys/);
  assert.throws(() => withPublicationKeys(standIn, { ...keys, revision: { akcsKeyId: 'not-a-uuid', publicKeyJwk: jwk('q') } }), /key id and a P-256 public key/);
});

const vault = '[env.hope]\nname = "hope-vault"\n\n[env.hope.vars]\nESTATE_ID = "hope"\nCHAIN_ID = "3434"\n\n' +
  '[[env.hope.durable_objects.bindings]]\nname = "SA_BUDGET"\nclass_name = "SmartAgentBudgetDO"\n\n[[env.hope.migrations]]\ntag = "v1"\nnew_sqlite_classes = ["SmartAgentBudgetDO"]\n\n' +
  '[env.blue]\nname = "blue-vault"\n[env.blue.vars]\nESTATE_ID = "blue"\n\n[[env.blue.vpc_services]]\nbinding = "ESTATE_PUBLICATION"\nservice_id = "22222222-2222-4333-8444-555555555555"\n';

/** One setting of one estate's `[env.<id>.vars]` table, from the settings text. */
const settingOf = (toml: string, estate: string, key: string) => new RegExp('^' + key + ' = "(.*)"$', 'm').exec(toml.split(/(?=^\s*\[{1,2}env\.)/m).find((s) => s.trimStart().startsWith('[env.' + estate + '.vars]'))!)?.[1];

test('signing-route moves the estate’s record, the vault’s publisher binding and the authority’s binding together, and back to exactly what they were', () => {
  const station = issuerHostPlan(hostFacts), direct = issuerHostPlan({ ...hostFacts, signerService: 'hope-issuance-signer' });
  // The plans differ only in the publisher's route and the tenant the status keys are in.
  assert.deepEqual(station.vault.publisher, { record: station.record, revision: station.vault.publisher.revision, publicationVpcServiceId: operatorJson.publication.vpcServiceId });
  assert.deepEqual(direct.vault.publisher, { record: station.record, revision: station.vault.publisher.revision, signerService: 'hope-issuance-signer' });
  assert.equal(station.station.publication.pins.tenantId, 'hope-issuer-v1');
  assert.deepEqual(direct.hostPins, station.hostPins);
  const onStation = stageIssuerHost(vault, station.vault as never);
  assert.match(onStation, /\[\[env\.hope\.vpc_services\]\]\nbinding = "ESTATE_PUBLICATION"\nservice_id = "11111111-2222-4333-8444-555555555555"\n/);
  assert.equal(settingOf(onStation, 'hope', 'ESTATE_SIGNING'), undefined);

  // To direct: one binding, now a service; the setting; nothing else of this block and nothing of another estate's.
  const moved = routeIssuerPublication(onStation, 'hope', { direct: 'hope-issuance-signer' });
  assert.match(moved, /\[\[env\.hope\.services\]\]\nbinding = "ESTATE_PUBLICATION"\nservice = "hope-issuance-signer"\n/);
  assert.doesNotMatch(moved, /\[\[env\.hope\.vpc_services\]\]/);
  assert.equal(settingOf(moved, 'hope', 'ESTATE_SIGNING'), 'direct');
  assert.match(moved, /\[\[env\.blue\.vpc_services\]\]\nbinding = "ESTATE_PUBLICATION"\nservice_id = "22222222-2222-4333-8444-555555555555"\n/);
  assert.equal(settingOf(moved, 'blue', 'ESTATE_SIGNING'), undefined);
  const strip = (t: string) => t.replace(/\[\[env\.hope\.(vpc_services|services)\]\]\nbinding = "ESTATE_PUBLICATION"\n.*\n/, '').replace(/^ESTATE_SIGNING = .*\n/m, '').replace(/\n{2,}/g, '\n');
  assert.equal(strip(moved), strip(onStation));
  assert.equal(routeIssuerPublication(moved, 'hope', { direct: 'hope-issuance-signer' }), moved);
  // What issuer-host stages for a direct estate is the same block; and it refuses to stage over the other arrangement.
  assert.equal(stageIssuerHost(moved, direct.vault as never), moved);
  assert.throws(() => stageIssuerHost(moved, station.vault as never), /conflicting_issuer_host/);
  assert.throws(() => stageIssuerHost(onStation, direct.vault as never), /conflicting_issuer_host_service/);
  assert.match(stageIssuerHost(vault, direct.vault as never), /\[\[env\.hope\.services\]\]\nbinding = "ESTATE_PUBLICATION"\nservice = "hope-issuance-signer"\n/);
  // Back: the station's binding and no setting.
  const back = routeIssuerPublication(moved, 'hope', { station: operatorJson.publication.vpcServiceId });
  assert.equal(back, onStation);   // byte for byte
  assert.match(back, /\[\[env\.hope\.vpc_services\]\]\nbinding = "ESTATE_PUBLICATION"\nservice_id = "11111111-2222-4333-8444-555555555555"\n/);
  assert.equal(settingOf(back, 'hope', 'ESTATE_SIGNING'), undefined);
  assert.equal(stageIssuerHost(back, station.vault as never), back);
  assert.throws(() => routeIssuerPublication(vault, 'hope', { direct: 'hope-issuance-signer' }), /no_list_publisher_to_move/);
  assert.throws(() => routeIssuerPublication(onStation, 'hope', { station: 'not-a-uuid' }), /invalid_publication_route/);
  assert.throws(() => issuerHostPlan({ ...hostFacts, operator: parseOperatorIssuerPins(JSON.stringify({ ...operatorJson, direct: undefined })), signerService: 'hope-issuance-signer' }), /no direct block/);

  // The authority Worker's settings: the station's VPC binding or the signer's service binding, never both.
  const workerFacts: IssuanceWorkerFacts = { ...facts,
    templates: { approver: readFileSync('apps/agent-runtime/wrangler.estate-approver.toml', 'utf8'), authority: readFileSync('apps/agent-runtime/wrangler.estate-authority.toml', 'utf8') },
    vault: 'hope-vault', runtime: 'hope-runtime', townFinalityService: 'town-finality', accreditationService: 'town-accreditation',
    accreditation: { uid: hex('6', 64), chainId: CHAIN, rootDigest: hex('7', 64) }, universalSignatureValidator: hex('F').replace('0X', '0x'), townEpoch: 'ep_0123456789abcdef',
    akcs: { baseUrl: 'https://kms.example', tenantId: ESTATE }, approverCallerSha256: sha('d'), vpcServiceId: operatorJson.issuance.vpcServiceId, publicFetch: true };
  const viaStation = issuanceWorkerConfigs(workerFacts).authority;
  const signer = { worker: 'hope-issuance-signer', tenantId: TENANT, callers: signerNames(ESTATE).callers, release: RELEASE_VPC };
  const directRecord = routedRecord({ ...record, signer }, 'direct');
  const viaSigner = issuanceWorkerConfigs({ ...workerFacts, record: directRecord, signerService: 'hope-issuance-signer' }).authority;
  assert.match(viaStation, /\[\[vpc_services\]\]\nbinding = "BROKER_VPC"\nservice_id = "99999999-2222-4333-8444-555555555555"\n/);
  assert.match(viaStation, /^BROKER_STATION = "estate"$/m);
  assert.match(viaSigner, /\[\[services\]\]\nbinding = "ESTATE_SIGNER"\nservice = "hope-issuance-signer"\n/);
  assert.match(viaSigner, /^BROKER_STATION = "estate-direct"$/m);
  assert.doesNotMatch(viaSigner, /vpc_services|BROKER_VPC/);
  assert.equal(routeAuthorityConfig(viaStation, { direct: 'hope-issuance-signer' }), viaSigner);
  assert.equal(routeAuthorityConfig(viaSigner, { station: operatorJson.issuance.vpcServiceId }), viaStation);
  assert.equal(routeAuthorityConfig(viaSigner, { direct: 'hope-issuance-signer' }), viaSigner);
  // A direct estate needs no VPC service id at all; the record and the staged binding must agree.
  assert.equal(issuanceWorkerConfigs({ ...workerFacts, vpcServiceId: undefined, record: directRecord, signerService: 'hope-issuance-signer' }).authority, viaSigner);
  assert.throws(() => issuanceWorkerConfigs({ ...workerFacts, signerService: 'hope-issuance-signer' }), /disagree about the arrangement/);
  assert.throws(() => issuanceWorkerConfigs({ ...workerFacts, record: directRecord }), /disagree about the arrangement/);
  assert.throws(() => routeAuthorityConfig('name = "x"\n', { direct: 'hope-issuance-signer' }), /exactly one/);

  // The record: direct only after the signer is installed; station removes the word and keeps the signer.
  assert.throws(() => routedRecord(record, 'direct'), /run issuance-signer first/);
  assert.deepEqual(routedRecord(directRecord, 'station'), { ...record, signer });
  assert.throws(() => routedRecord(record, 'other' as never), /--to direct or --to station/);
  assert.deepEqual(parseIssuanceRecord(JSON.stringify(directRecord), ESTATE), directRecord);
  assert.throws(() => parseIssuanceRecord(JSON.stringify({ ...record, signing: 'direct' }), ESTATE), /no signer installed/);
  assert.throws(() => parseIssuanceRecord(JSON.stringify({ ...record, signer, signing: 'station' }), ESTATE), /arrangement this build does not know/);
});

test('the operator’s pins take the direct block, and a direct estate needs no VPC service', () => {
  assert.deepEqual(operator.direct, { tenantId: TENANT, release: releasePins });
  const { vpcServiceId: _p, ...publication } = operatorJson.publication, { vpcServiceId: _i, ...issuance } = operatorJson.issuance;
  assert.equal(parseOperatorIssuerPins(JSON.stringify({ ...operatorJson, publication, issuance })).publication.vpcServiceId, undefined);
  // Without the direct block the two ids stay required.
  assert.throws(() => parseOperatorIssuerPins(JSON.stringify({ ...operatorJson, direct: undefined, publication })), /publication names/);
  assert.throws(() => parseOperatorIssuerPins(JSON.stringify({ ...operatorJson, direct: undefined, issuance })), /issuance names/);
  for (const bad of [{ tenantId: 'Hope' }, { release: { ...releasePins, vpcServiceId: 'issuance-release' } }, { release: { ...releasePins, revision: releasePins.evidence } }, { release: { ...releasePins, evidence: { ...releasePins.evidence, keyUrl: 'https://kv-test-ab.vault.azure.net/keys/evidence' } } },
    { release: undefined }, { releaseService: 'issuance-release' }, { extra: 1 }, { accreditors: { tenant: TENANT, maxPerHour: 4, entries: [{}], purposes: ['issuer-key:x'], callerSha256: [sha('1')] } },
    { accreditors: { tenant: 'ap1-accreditors-v1', maxPerHour: 4, entries: [{}], purposes: ['relay'], callerSha256: [sha('1')] } }, { accreditors: { tenant: 'ap1-accreditors-v1', maxPerHour: 4, entries: [{}], purposes: ['issuer-key:x'], callerSha256: [sha('1'), sha('1')] } }])
    assert.throws(() => parseOperatorIssuerPins(JSON.stringify({ ...operatorJson, direct: { ...operatorJson.direct, ...bad } })), /direct names/, JSON.stringify(bad));
  // A direct estate with no VPC service cannot be staged on the station.
  const noVpc = parseOperatorIssuerPins(JSON.stringify({ ...operatorJson, publication, issuance }));
  assert.throws(() => issuerHostPlan({ ...hostFacts, operator: noVpc }), /not on the direct arrangement/);
  assert.equal((issuerHostPlan({ ...hostFacts, operator: noVpc, signerService: 'hope-issuance-signer' }).vault.publisher as { signerService: string }).signerService, 'hope-issuance-signer');
});

test('the signer has the account-only email binding only when the estate\'s record says so', () => {
  assert.equal(accountEmailBinding(undefined), '');
  assert.match(accountEmailBinding('hope-runtime'), /^\n\[\[services\]\]\nbinding = "ACCOUNT_EMAIL_KEY"\nservice = "hope-runtime"\nentrypoint = "AccountEmailKeyHolder"\n$/);
  assert.throws(() => accountEmailBinding('Not A Worker'));
});

const directOnly = parseOperatorIssuerPins(JSON.stringify({ ...operatorJson,
  publication: { ...operatorJson.publication, vpcServiceId: undefined }, issuance: { evidence } }));
const installed = { ...record, signer: { worker: signerNames(ESTATE).worker, tenantId: TENANT, callers: signerNames(ESTATE).callers, release: RELEASE_VPC } };
const initial = { operator: directOnly, issuer: agent, chainId: CHAIN, now: NOW, hostConfigured: false, authorityConfigured: false,
  release: withReleaseRow(release, releaseRowOf(signerFacts(), sha('9'), estateCredentialRowsAt(HOME).map((r) => r.signedType))) };

test('a first direct route records the signer before the issuer host or authority exists', () => {
  const next = initialDirectRecord(installed, initial);
  assert.deepEqual(next, { ...installed, signing: 'direct' });
  assert.deepEqual(initialDirectRecord(next, initial), next);
  assert.deepEqual(parseIssuanceRecord(JSON.stringify(next), ESTATE), next);
  const plan = issuerHostPlan({ ...hostFacts, operator: directOnly, signerService: next.signer!.worker });
  const staged = stageIssuerHost(vault, plan.vault);
  assert.equal(issuerHostConfigured(vault, ESTATE), false);
  assert.equal(issuerHostConfigured(staged, ESTATE), true);
  assert.equal(issuerHostConfigured(vault, 'blue'), true);
  assert.equal(settingOf(staged, ESTATE, 'ESTATE_SIGNING'), 'direct');
  assert.throws(() => issuerHostConfigured(vault, 'missing'), /ambiguous/);
});

test('a first direct route cannot migrate an installed host or change an existing station', () => {
  assert.throws(() => initialDirectRecord(installed, { ...initial, operator }), /without station/);
  assert.throws(() => initialDirectRecord(installed, { ...initial, hostConfigured: true }), /without --initial/);
  assert.throws(() => initialDirectRecord(installed, { ...initial, authorityConfigured: true }), /without --initial/);
  assert.ok(issuerHostConfigured(vault.replace('[env.hope.vars]', '[env.hope.vars]\nESTATE_ISSUER_HOST = "x"'), ESTATE));
});

test('a first direct route requires the matching signer, current release row and standing approval', () => {
  assert.throws(() => initialDirectRecord(record, initial), /run issuance-signer first/);
  assert.throws(() => initialDirectRecord({ ...installed, signer: { ...installed.signer, worker: 'blue-issuance-signer' } }, initial), /installed signer/);
  assert.throws(() => initialDirectRecord(installed, { ...initial, release }), /current release row/);
  assert.throws(() => initialDirectRecord(installed, { ...initial, chainId: CHAIN + 1 }), /current release row/);
  assert.throws(() => initialDirectRecord(installed, { ...initial, now: record.callers!.expiresAt }), /current release row/);
  assert.throws(() => initialDirectRecord({ ...installed, standing: undefined }, initial), /standing wire/);
  assert.throws(() => initialDirectRecord({ ...installed, standing: { ...record.standing!, validUntil: NOW } }, initial), /standing wire/);
});
