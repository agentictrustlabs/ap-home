import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ESTATE_ISSUER_STEPS, ESTATE_ISSUER_STEP_EFFECTS, enrolOutcome, facetTypesWork, foundedOutcome, issuerHostPlan, operatorRequest, parseOperatorIssuerPins, type IssuerHostFacts } from './estate-issuer-steps.mts';
import { stageIssuerHost, stageIssuerRuntime, stageMembershipBindings, ISSUER_PUBLISHED, ISSUER_SENDER_ENTRYPOINT, LIST_PUBLISHER_SECRETS } from './estate-membership.mts';
import { HOSTED_STEPS, OWN_STEPS } from './plan.mts';
import { estateIssuerPins } from '../../apps/vault/src/estate-issuer-composition.ts';
import { issuerSenderPins } from '../../apps/agent-runtime/src/issuer-sender.ts';
import { estatePublicationKeys, revisionBrokerPins } from '../../apps/agent-runtime/src/evidence/estate-publication-broker.ts';
import { estateIssuerFacet, parseEstateIssuer } from '../../apps/shared/src/estate-issuer.ts';
import { estateIssuerCredentialTypes } from '../../apps/shared/src/estate-issuer-names.ts';

const hex = (c: string, n = 40) => '0x' + c.repeat(n);
const sha = (c: string) => c.repeat(64);
const jwk = (c: string) => ({ kty: 'EC', crv: 'P-256', x: c.repeat(43), y: 'y'.repeat(43) });
const agent = hex('1');
const facet = (suite: 'es256-vc-jose' | 'es256-sd-jwt', key: string, akcsKeyId: string) => ({ suite, akcsKeyId, attestation: hex('9', 64),
  document: { facet: estateIssuerFacet({ homeOrigin: 'https://home.example', agent, estate: 'hope', suite, publicKeyJwk: jwk(key), validFrom: '2026-12-01T00:00:00.000Z' }), facetHash: hex('8', 64), signature: '0x01' } });
const issuer = { type: 'ap.estate-issuer.v1', statusMode: 'bootstrap', agent, chainId: 3434, attestationRegistry: hex('d'), facets: [facet('es256-vc-jose', 'a', 'akcs-jose'), facet('es256-sd-jwt', 'b', 'akcs-sd')] };
const operator = { observerId: 'eip155:3431798:' + hex('b'), commonsEpoch: 'ep_commons', predicate: hex('5', 64), accreditation: { uid: hex('6', 64), chainId: 3434 }, rootDigest: hex('7', 64),
  commonsFinalityUrl: 'https://finality.commons.example', observerUrl: 'https://observer.example', townFinalityService: 'town-finality', accreditationService: 'town-accreditation',
  approverSha256: sha('e'), publication: { vpcServiceId: '11111111-2222-4333-8444-555555555555', evidence: { issuer: 'https://revision-evidence.example', audience: 'key-service-revision' },
    keys: { 'es256-vc-jose': { akcsKeyId: 'akcs-jose', publicKeyJwk: jwk('a') }, 'es256-sd-jwt': { akcsKeyId: 'akcs-sd', publicKeyJwk: jwk('b') }, revision: { akcsKeyId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', publicKeyJwk: jwk('r') } } } };
const revision = { keyId: 'issuer-publication:hope-connect-1', publicKeyJwk: jwk('r') };
const facts: IssuerHostFacts = { estate: 'hope', estateName: 'Hope', homeOrigin: 'https://home.hope.example', chainId: 3434, descriptorEpoch: 'ep_0123456789abcdef',
  resolver: hex('2').toUpperCase().replace('0X', '0x'), entryPoint: hex('E').replace('0X', '0x'), issuer,
  operator: parseOperatorIssuerPins(JSON.stringify(operator)), tokens: { callerSha256: sha('a'), operatorSha256: sha('b'), senderSha256: sha('c'), publicationSha256: sha('d') },
  vault: 'hope-vault', runtime: 'hope-runtime' };

test('a dry run of issuer-host stages in memory: it writes no settings, declares nothing and keeps no state', () => {
  const run = readFileSync('scripts/estate-oneclick/run.mts', 'utf8');
  const step = run.slice(run.indexOf("  'issuer-host': {"), run.indexOf("  'issuer-enrol': {"));
  // Every write of the checkout, the declaration or the step's state sits behind the dry-run branch.
  const live = step.slice(step.indexOf('} else {'));
  for (const write of ['writeFileSync(TOML_PATHS.vault', 'writeFileSync(TOML_PATHS.runtime', 'writeDecl(', "setVar('runtime', 'ISSUER'"]) {
    assert.equal(step.split(write).length, 2, write);
    assert.ok(live.includes(write) && step.indexOf('if (DRY) {') < step.indexOf(write), write);
  }
  assert.ok(step.indexOf("if (DRY) return { state: 'done'") > 0 && step.indexOf("if (DRY) return { state: 'done'") < step.indexOf('state.issuerDeployed ='));
  // Before the issuer is declared, a dry run plans the issuer the `issuer` step would declare; a real run never does.
  assert.match(step, /issuer: DRY \? \(await declaredOrPlannedIssuer\(d, operator\)\)\.issuer : d\.issuer/);
});

test('the estate issuer’s steps are run by name only, each says what it changes, and each has a step in the builder’s table', () => {
  const run = readFileSync('scripts/estate-oneclick/run.mts', 'utf8');
  for (const step of [...ESTATE_ISSUER_STEPS, 'issuer-operator']) assert.match(run, new RegExp(`^  '${step}': \\{$`, 'm'), step);
  const listed = new Set<string>([...HOSTED_STEPS, ...OWN_STEPS.town, ...OWN_STEPS.estate, ...OWN_STEPS.finish]);
  for (const step of ESTATE_ISSUER_STEPS) {
    assert.ok(!listed.has(step), step + ' must not join the one-click list');
    assert.ok(ESTATE_ISSUER_STEP_EFFECTS[step].reads && ESTATE_ISSUER_STEP_EFFECTS[step].changes, step);
  }
  // No step falls back to a default town: the town is the build's own resolution.
  const added = run.slice(run.indexOf("'issuer-types': {"), run.indexOf("  accredit: {"));
  assert.doesNotMatch(added, /loadTown\(|faithchain/);
  assert.match(added, /TOWN\.descriptor/);
});

test('issuer-types: both facets must name exactly the estate’s credential types, three for the JOSE facet', () => {
  assert.equal(estateIssuerCredentialTypes(undefined)['es256-vc-jose'].length, 3);
  assert.deepEqual(facetTypesWork(issuer, 'https://home.example'), []);
  assert.deepEqual(facetTypesWork(null, 'https://home.example'), ['es256-vc-jose', 'es256-sd-jwt']);
  const old = structuredClone(issuer);
  old.facets[0]!.document.facet.credentialTypes = old.facets[0]!.document.facet.credentialTypes.slice(0, 2);
  assert.deepEqual(facetTypesWork(old, 'https://home.example'), ['es256-vc-jose']);
});

test('the operator’s pins are public, closed and never guessed', () => {
  assert.deepEqual(parseOperatorIssuerPins(JSON.stringify({ ...operator, townEpoch: 'ep_town', tickMs: 120000 })).townEpoch, 'ep_town');
  for (const bad of [{ observerId: 'eip155:1:' + hex('B') }, { predicate: hex('0', 64) }, { observerUrl: 'http://observer.example' }, { observerUrl: operator.commonsFinalityUrl },
    { accreditationService: 'town-finality' }, { approverSha256: 'x' }, { publication: { ...operator.publication, vpcServiceId: 'x' } }, { publication: { ...operator.publication, token: 't' } }, { publication: { ...operator.publication, evidence: { ...operator.publication.evidence, vpcServiceId: 'x' } } },
    { publication: { ...operator.publication, keys: { ...operator.publication.keys, revision: operator.publication.keys['es256-sd-jwt'] } } },
    { publication: { ...operator.publication, keys: { ...operator.publication.keys, revision: { akcsKeyId: 'r', publicKeyJwk: { ...jwk('r'), d: 'private' } } } } }, { evidence: { issuer: 'https://x.example', audience: 'a' } }, { extra: 1 }])
    assert.throws(() => parseOperatorIssuerPins(JSON.stringify({ ...operator, ...bad })), undefined, JSON.stringify(bad));
  const { rootDigest: _dropped, ...missing } = operator;
  assert.throws(() => parseOperatorIssuerPins(JSON.stringify(missing)), /must name exactly/);
});

test('issuer-host: one plan gives pins every installed part accepts, for a descriptor town', () => {
  const plan = issuerHostPlan(facts);
  // The vault host, the runtime's sender and the estate station's publication process each parse their own pins
  // from this one plan.
  assert.deepEqual(estateIssuerPins(JSON.stringify(plan.hostPins)), plan.hostPins);
  assert.deepEqual(issuerSenderPins(JSON.stringify(plan.senderPins)), plan.senderPins);
  const station = plan.station.publication;
  assert.deepEqual(revisionBrokerPins(structuredClone(station.pins)), station.pins);
  assert.deepEqual(estatePublicationKeys(structuredClone(station.keys), station.pins), station.keys);
  // The estate's status keys are in its own tenant on the isolated listener: the list keys are the declared facets'.
  assert.equal(station.pins.tenantId, 'hope-issuer-v1');
  assert.equal(station.pins.keyId, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  assert.deepEqual(station.keys.lists.map((k) => k.akcsKeyId), ['akcs-jose', 'akcs-sd']);
  // The town's epoch is the descriptor's; the chain addresses are the estate's own settings, lower-cased.
  assert.equal(plan.hostPins.townEpoch, 'ep_0123456789abcdef');
  assert.equal(plan.hostPins.resolver, hex('2'));
  assert.equal(plan.senderPins.entryPoint, hex('e'));
  assert.equal(plan.senderPins.callerSha256, sha('c'));
  assert.deepEqual(plan.station.publicationCaller, { role: 'publication', tokenHash: sha('d') });
  assert.equal(station.pins.issuer, 'eip155:3434:' + agent);
  // The record the vault and the runtime publish is the declared issuer in status mode `vault`.
  assert.equal(parseEstateIssuer(JSON.stringify(plan.record))!.statusMode, 'vault');
  // Only digests and public values: no token, and the plan names secrets without a value.
  assert.doesNotMatch(JSON.stringify(plan), /Bearer |"d":/);
  // No Worker holds a key-service token for a list or a revision.
  assert.doesNotMatch(JSON.stringify(plan.secrets), /AKCS_/);
  assert.deepEqual(plan.secrets.vault, ['ISSUER_SENDER_TOKEN', 'ESTATE_PUBLICATION_TOKEN', 'COMMONS_RPC_URL']);
  for (const secret of LIST_PUBLISHER_SECRETS) assert.ok(plan.secrets.vault.includes(secret), secret);

  // A town with a committed profile has no descriptor: its operator pins the epoch, or the step stops.
  const { descriptorEpoch: _epoch, ...profileTown } = facts;
  assert.throws(() => issuerHostPlan(profileTown), /no town epoch/);
  assert.equal(issuerHostPlan({ ...profileTown, operator: { ...facts.operator, townEpoch: 'ep_town' } }).senderPins.townEpoch, 'ep_town');
  // Each earlier step is required by name.
  assert.throws(() => issuerHostPlan({ ...facts, issuer: {} }), /run the issuer step first/);
  // Facets declared over keys that are not the operator's on the isolated listener cannot publish.
  const elsewhere = { ...facts.operator, publication: { ...facts.operator.publication, keys: { ...facts.operator.publication.keys, 'es256-vc-jose': { akcsKeyId: 'shared-service-key', publicKeyJwk: jwk('a') } } } };
  assert.throws(() => issuerHostPlan({ ...facts, operator: elsewhere }), /not over the operator's keys on the isolated listener/);
  assert.throws(() => issuerHostPlan({ ...facts, tokens: { ...facts.tokens, senderSha256: sha('a') } }), /distinct token digests/);
  assert.throws(() => issuerHostPlan({ ...facts, resolver: '' }), /PROFILE_RESOLVER or ENTRY_POINT/);
  const old = structuredClone(issuer);
  old.facets[0]!.document.facet.credentialTypes = ['urn:ap:EstateMembership'];
  assert.throws(() => issuerHostPlan({ ...facts, issuer: old }), /run issuer-types first/);
});

const vaultToml = '[env.hope]\nname = "hope-vault"\n\n[env.hope.vars]\nESTATE_ID = "hope"\n\n[[env.hope.migrations]]\ntag = "v1"\nnew_sqlite_classes = ["SmartAgentBudgetDO"]\n\n[env.blue]\nname = "blue-vault"\n[env.blue.vars]\nESTATE_ID = "blue"\n';
const runtimeToml = '[env.hope]\nname = "hope-runtime"\n\n[env.hope.vars]\nESTATE_ID = "hope"\n\n[env.blue]\nname = "blue-runtime"\n[env.blue.vars]\nESTATE_ID = "blue"\n';

test('issuer-host: the plan stages this estate’s vault and runtime blocks once, with the sender, the publisher and the served lists', () => {
  const plan = issuerHostPlan(facts);
  const vault = stageIssuerHost(vaultToml, plan.vault);
  assert.ok(vault.includes(`[[env.hope.services]]\nbinding = "ISSUER_SENDER"\nservice = "hope-runtime"\nentrypoint = "${ISSUER_SENDER_ENTRYPOINT}"\n`));
  assert.ok(vault.includes('[[env.hope.vpc_services]]\nbinding = "ESTATE_PUBLICATION"\nservice_id = "11111111-2222-4333-8444-555555555555"\n'));
  assert.deepEqual(JSON.parse(/^ESTATE_ISSUER_RECORD = '(.*)'$/m.exec(vault)![1]!), plan.record);
  assert.deepEqual(JSON.parse(/^ISSUER_REVISION = '(.*)'$/m.exec(vault)![1]!), revision);
  assert.doesNotMatch(vault, /AKCS_ISSUER|akcs-jose.*REVISION/);
  assert.equal(stageIssuerHost(vault, plan.vault), vault);
  for (const secret of [...LIST_PUBLISHER_SECRETS, 'ISSUER_SENDER_TOKEN', 'COMMONS_RPC_URL']) assert.ok(!vault.includes(secret), secret);
  assert.throws(() => stageIssuerHost(vault, { ...plan.vault, publisher: { ...plan.vault.publisher, publicationVpcServiceId: '99999999-2222-4333-8444-555555555555' } }), /conflicting_issuer_host_service/);
  assert.throws(() => stageIssuerHost(vaultToml, { ...plan.vault, publisher: { ...plan.vault.publisher, record: { ...plan.record, statusMode: 'bootstrap' } } }), /invalid_list_publisher/);
  assert.throws(() => stageIssuerHost(vaultToml, { ...plan.vault, publisher: { ...plan.vault.publisher, revision: { ...revision, publicKeyJwk: { ...revision.publicKeyJwk, d: 'private' } } } }), /invalid_list_publisher/);

  const runtime = stageIssuerRuntime(stageMembershipBindings(runtimeToml, 'hope', 'hope-vault'), plan.runtime);
  assert.deepEqual(issuerSenderPins(/^ISSUER_SENDER = '(.*)'$/m.exec(runtime)![1]!), plan.senderPins);
  assert.ok(runtime.includes('[[env.hope.services]]\nbinding = "TOWN_FINALITY"\nservice = "town-finality"\n'));
  assert.ok(runtime.includes(`[[env.hope.services]]\nbinding = "${ISSUER_PUBLISHED.binding}"\nservice = "hope-vault"\nentrypoint = "${ISSUER_PUBLISHED.entrypoint}"\n`));
  assert.ok(runtime.includes('binding = "ESTATE_MEMBERSHIP_ISSUER"\nservice = "hope-vault"\nentrypoint = "EstateMembershipHost"'));
  assert.equal(stageIssuerRuntime(runtime, plan.runtime), runtime);
  assert.equal(/^ESTATE_NAME = '(.*)'$/m.exec(runtime)?.[1], plan.hostPins.estateName);
  assert.throws(() => stageIssuerRuntime(runtime, { ...plan.runtime, estateName: 'hope' }), /conflicting_issuer_runtime_name/);
  assert.throws(() => stageIssuerRuntime(runtimeToml, { ...plan.runtime, estateName: 'Bad\nName' }), /invalid_issuer_runtime_name/);
  assert.doesNotMatch(stageIssuerRuntime(runtimeToml, { ...plan.runtime, estateName: 'hope' }), /ESTATE_NAME/);
  // Only this estate's block changed.
  assert.ok(runtime.includes('[env.blue]\nname = "blue-runtime"\n[env.blue.vars]\nESTATE_ID = "blue"\n'));
  assert.doesNotMatch(runtime.slice(runtime.indexOf('[env.blue]'), runtime.indexOf('[[env.hope.services]]')), /ISSUER|FINALITY/);
  assert.throws(() => stageIssuerRuntime(runtime, { ...plan.runtime, townFinalityService: 'other-finality' }), /conflicting_issuer_runtime_service/);
  assert.throws(() => stageIssuerRuntime(runtime, { ...plan.runtime, senderPins: { ...plan.senderPins, callerSha256: sha('f') } }), /conflicting_issuer_runtime_setting/);
  assert.throws(() => stageIssuerRuntime(runtimeToml, { ...plan.runtime, senderPins: { ...plan.senderPins, token: 'x' } }), /invalid_issuer_runtime/);
  // An estate whose vault publishes no lists gets the sender and no served-lists binding.
  assert.doesNotMatch(stageIssuerRuntime(runtimeToml, { ...plan.runtime, published: false }), /ISSUER_PUBLISHED/);
});

test('the operator command reaches the host through the runtime’s relay with the operator’s own token, and nothing else', () => {
  const token = 'o'.repeat(43);
  assert.deepEqual(operatorRequest('https://hope-runtime.example.workers.dev', 'read', token), { url: 'https://hope-runtime.example.workers.dev/ops/estate-issuer/status',
    init: { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{}' } });
  assert.match(operatorRequest('https://hope-runtime.example.workers.dev', 'enrol', token).url, /\/ops\/estate-issuer\/enrol$/);
  assert.throws(() => operatorRequest('https://hope-runtime.example.workers.dev', 'change' as never, token), /read or enrol/);
  assert.throws(() => operatorRequest('http://hope-runtime.example', 'read', token), /https origin/);
  assert.throws(() => operatorRequest('https://hope-runtime.example.workers.dev', 'read', ''), /no operator token/);
});

test('enrolment and the founding credential check report what the host said, and pending is never a failure', () => {
  assert.equal(enrolOutcome({ state: 'enrolled', sequence: 1 }).state, 'done');
  assert.equal(enrolOutcome({ state: 'pending' }).state, 'waiting');
  assert.equal(enrolOutcome(null).state, 'failed');
  assert.equal(foundedOutcome(null).state, 'failed');
  assert.equal(foundedOutcome({ issuer: { enrolled: false, founded: false, sequence: null } }).state, 'waiting');
  assert.match(foundedOutcome({ issuer: { enrolled: true, founded: false, sequence: 1 } }).detail, /founding credential/);
  assert.equal(foundedOutcome({ issuer: { enrolled: true, founded: true, sequence: 2 }, lists: { state: 'published', sequence: 2 } }).state, 'done');
  assert.match(foundedOutcome({ issuer: { enrolled: true, founded: true, sequence: 2 }, lists: { state: 'failed', error: 'estate_publication_unavailable' } }).detail, /estate_publication_unavailable/);
});
