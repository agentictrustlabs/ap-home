import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ISSUER_HOST_SECRETS, MEMBERSHIP_CALLER_SECRET, membershipServices, membershipTrustFile, membershipTrustWorkerConfig, membershipWorkerConfigs, stageIssuerHost, stageMembershipBindings } from './estate-membership.mts';
import { createMembershipTrustWorker } from '../../apps/agent-runtime/src/estate-membership-trust-worker.ts';
import { estateIssuerPins } from '../../apps/vault/src/estate-issuer-composition.ts';

const toml = '[env.hope]\nname = "hope-runtime"\n[env.hope.vars]\nESTATE_ID = "hope"\n' +
  '[env.blue]\nname = "blue-runtime"\n[env.blue.vars]\nESTATE_ID = "blue"\n[[env.blue.services]]\nbinding = "ESTATE_MEMBERSHIP_ISSUER"\nservice = "blue-vault"\nentrypoint = "EstateMembershipHost"\n';

test('the builder stages this estate’s two private bindings once, and never another estate’s service', () => {
  const staged = stageMembershipBindings(toml, 'hope');
  // The issuer is the vault Worker's private entrypoint: the runtime's code is unchanged, only its binding target moves.
  assert.match(staged, /\[\[env\.hope\.services\]\]\nbinding = "ESTATE_MEMBERSHIP_ISSUER"\nservice = "hope-vault"\nentrypoint = "EstateMembershipHost"\n/);
  // The retired relay Worker is a conflict the operator removes; the builder never rewrites a binding.
  assert.throws(() => stageMembershipBindings(toml + '[[env.hope.services]]\nbinding = "ESTATE_MEMBERSHIP_ISSUER"\nservice = "hope-membership-issuer"\n', 'hope'), /conflicting_membership_service/);
  assert.match(staged, /\[\[env\.hope\.services\]\]\nbinding = "ESTATE_MEMBERSHIP_TRUST"\nservice = "hope-membership-trust"/);
  assert.equal(stageMembershipBindings(staged, 'hope'), staged);
  assert.ok(staged.startsWith(toml.trimEnd()));
  assert.throws(() => stageMembershipBindings(toml + '[[env.hope.services]]\nbinding = "ESTATE_MEMBERSHIP_TRUST"\nservice = "blue-membership-trust"\n', 'hope'), /conflicting_membership_service/);
  assert.throws(() => stageMembershipBindings(toml, 'green'), /ambiguous_runtime_config/);
  assert.throws(() => membershipServices('Hope'), /invalid_estate/);
  // The caller is a Worker secret: it is named, and no value for it is ever staged.
  assert.equal(MEMBERSHIP_CALLER_SECRET, 'ESTATE_MEMBERSHIP_ISSUER_TOKEN');
  assert.doesNotMatch(staged, /ESTATE_MEMBERSHIP_ISSUER_TOKEN/);
});

test('the trust reader is private: no route, no public host, and only the pinned binding; the issuer has no Worker of its own', () => {
  const input = { estate: 'hope', runtime: 'hope-runtime', accreditationService: 'town-accreditation',
    vars: { CHAIN_ID: '22', BROKER_ISS: 'https://home.example', ISSUER: '{}' },
    trustPins: { accreditation: { uid: '0x' + 'a'.repeat(64), chainId: 22 }, rootDigest: '0x' + 'b'.repeat(64) } };
  const configs = membershipWorkerConfigs(input);
  assert.deepEqual(Object.keys(configs), ['trust']);
  const { trust } = configs;
  assert.deepEqual([trust.workers_dev, trust.preview_urls, trust.routes], [false, false, []]);
  assert.deepEqual(JSON.parse(trust.vars.ESTATE_MEMBERSHIP_TRUST_PINS), input.trustPins);
  assert.deepEqual(trust.services, [{ binding: 'MEMBERSHIP_ACCREDITATION', service: 'town-accreditation' }]);
  assert.throws(() => membershipWorkerConfigs({ ...input, accreditationService: 'hope-runtime' }), /invalid_membership_installation/);
  assert.throws(() => membershipWorkerConfigs({ ...input, accreditationService: 'hope-vault' }), /invalid_membership_installation/);
  assert.throws(() => membershipWorkerConfigs({ ...input, trustPins: { ...input.trustPins, rootDigest: '0x' + '0'.repeat(64) } }), /invalid_membership_installation/);
});

test('the trust reader’s settings file is one private Worker bound to the town’s resolver, and the Worker accepts it', () => {
  const agent = '0x' + '1'.repeat(40);
  const issuer = JSON.stringify({ type: 'ap.estate-issuer.v1', statusMode: 'vault', agent, chainId: 22, attestationRegistry: '0x' + '3'.repeat(40), facets: [] });
  const input = { estate: 'hope', runtime: 'hope-runtime', accreditationService: 'town-accreditation',
    vars: { CHAIN_ID: '22', BROKER_ISS: 'https://home.hope.example', ISSUER: issuer },
    trustPins: { accreditation: { uid: '0x' + 'a'.repeat(64), chainId: 22 }, rootDigest: '0x' + 'b'.repeat(64) } };
  const text = membershipTrustWorkerConfig(input);
  assert.equal(membershipTrustFile('hope'), 'apps/agent-runtime/wrangler.hope-membership-trust.toml');
  // The name the runtime's ESTATE_MEMBERSHIP_TRUST binding is staged with, and the source beside the settings file.
  assert.match(text, /^name = "hope-membership-trust"$/m);
  assert.equal(membershipServices('hope').ESTATE_MEMBERSHIP_TRUST, 'hope-membership-trust');
  assert.match(text, /^main = "src\/estate-membership-trust-worker\.ts"$/m);
  // Private: no public host of any kind.
  assert.match(text, /^workers_dev = false\npreview_urls = false\nroutes = \[\]$/m);
  // One binding, to the pinned service name, and nothing else bound: no secret, no store, no other Worker.
  assert.equal(text.match(/^\[\[?[a-z_.]+\]?\]$/gm)?.join(), '[vars],[[services]]');
  assert.match(text, /\[\[services\]\]\nbinding = "MEMBERSHIP_ACCREDITATION"\nservice = "town-accreditation"\n/);
  // The Worker's own check accepts exactly these values, read back the way wrangler reads a TOML string.
  const vars = Object.fromEntries([...text.matchAll(/^([A-Z_]+) = (?:'(.*)'|"(.*)")$/gm)].map((m) => [m[1], m[2] ?? m[3]])) as Record<string, string>;
  assert.deepEqual(Object.keys(vars), ['CHAIN_ID', 'BROKER_ISS', 'ISSUER', 'ESTATE_MEMBERSHIP_TRUST_PINS']);
  assert.equal(vars.ISSUER, issuer);
  assert.deepEqual(JSON.parse(vars.ESTATE_MEMBERSHIP_TRUST_PINS!), input.trustPins);
  assert.ok(createMembershipTrustWorker({ ...vars, MEMBERSHIP_ACCREDITATION: { resolve: async () => ({ decision: 'not_accredited' }) } } as never));
  // Another chain's issuer, a missing issuer, the estate's own Workers as the resolver, a token in a value: all refused here.
  assert.throws(() => membershipTrustWorkerConfig({ ...input, vars: { ...input.vars, CHAIN_ID: '23' } }), /invalid_membership_installation/);
  assert.throws(() => membershipTrustWorkerConfig({ ...input, vars: { ...input.vars, ISSUER: '{}' } }), /invalid_membership_installation/);
  assert.throws(() => membershipTrustWorkerConfig({ ...input, accreditationService: 'hope-membership-trust' }), /invalid_membership_installation/);
  assert.throws(() => membershipTrustWorkerConfig({ ...input, vars: { ...input.vars, BROKER_ISS: 'https://home.hope.example/path' } }), /invalid_membership_installation/);
  assert.throws(() => membershipTrustWorkerConfig({ ...input, vars: { ...input.vars, ISSUER: issuer.replace('"facets":[]', '"facets":[],"d":"private"') } }), /invalid_membership_installation/);
});

const vault = '[env.hope]\nname = "hope-vault"\n\n[env.hope.vars]\nESTATE_ID = "hope"\nCHAIN_ID = "22"\n\n' +
  '[[env.hope.durable_objects.bindings]]\nname = "SA_BUDGET"\nclass_name = "SmartAgentBudgetDO"\n\n[[env.hope.migrations]]\ntag = "v1"\nnew_sqlite_classes = ["SmartAgentBudgetDO"]\n\n' +
  '[env.blue]\nname = "blue-vault"\n[env.blue.vars]\nESTATE_ID = "blue"\n';
const sha = (c: string) => c.repeat(64);
const pins = { estate: 'hope', estateName: 'Hope', homeOrigin: 'https://home.hope.example', chainId: 22, issuer: '0x' + '1'.repeat(40),
  keyId: 'issuer-key:vc-jose:hope-connect-1', akcsKeyId: 'k', facets: ['issuer-key:vc-jose:hope-connect-1', 'issuer-key:sd-jwt:hope-connect-1'],
  publicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43) }, resolver: '0x' + '2'.repeat(40), predicate: '0x' + '1'.repeat(64),
  entryPoint: '0x' + 'e'.repeat(40), observerId: 'eip155:23:0x' + 'b'.repeat(40), townEpoch: 'ep_town', commonsEpoch: 'ep_commons',
  callerSha256: sha('a'), approverSha256: sha('b'), operatorSha256: sha('c'), accreditation: { uid: '0x' + '5'.repeat(64), chainId: 22 }, rootDigest: '0x' + '6'.repeat(64) };
const host = { estate: 'hope', pins, townFinalityService: 'town-finality', commonsFinalityUrl: 'https://finality.commons.example',
  observerUrl: 'https://observer.example', accreditationService: 'town-accreditation', senderService: 'hope-issuer-sender' };

test('the builder stages the issuer host in this estate’s vault block: the clock, its additive migration, and private bindings', () => {
  const staged = stageIssuerHost(vault, host);
  assert.match(staged, /\[\[env\.hope\.durable_objects\.bindings\]\]\nname = "ISSUER_CLOCK"\nclass_name = "IssuerPublicationClock"\n/);
  // Additive: the next tag after the block's last, a new class, and the earlier migration untouched.
  assert.match(staged, /\[\[env\.hope\.migrations\]\]\ntag = "v2"\nnew_sqlite_classes = \["IssuerPublicationClock"\]\n/);
  assert.match(staged, /tag = "v1"\nnew_sqlite_classes = \["SmartAgentBudgetDO"\]/);
  assert.doesNotMatch(staged, /deleted_classes|renamed_classes/);
  for (const [binding, service] of [['TOWN_FINALITY', 'town-finality'], ['MEMBERSHIP_ACCREDITATION', 'town-accreditation'], ['ISSUER_SENDER', 'hope-issuer-sender']])
    assert.ok(staged.includes(`[[env.hope.services]]\nbinding = "${binding}"\nservice = "${service}"\n`), binding);
  // The observer and the other operator's finality reader are reached over HTTPS, never by a binding.
  assert.match(staged, /^COMMONS_FINALITY_URL = "https:\/\/finality\.commons\.example"$/m);
  assert.match(staged, /^ISSUER_OBSERVER_URL = "https:\/\/observer\.example"$/m);
  assert.doesNotMatch(staged, /binding = "(ISSUER_OBSERVER|COMMONS_FINALITY)"/);
  // The vars sit in this estate's own table, and the pins are exactly what the vault Worker accepts.
  const table = staged.slice(staged.indexOf('[env.hope.vars]'), staged.indexOf('[[env.hope.durable_objects'));
  const line = /^ESTATE_ISSUER_HOST = '(.*)'$/m.exec(table)![1]!;
  assert.deepEqual(estateIssuerPins(line), pins);
  // Only this estate's block changed, and a second run changes nothing.
  assert.ok(staged.includes('[env.blue]\nname = "blue-vault"\n[env.blue.vars]\nESTATE_ID = "blue"\n'));
  assert.equal(staged.split('[env.blue').length, vault.split('[env.blue').length);
  assert.doesNotMatch(staged.slice(staged.indexOf('[env.blue]'), staged.indexOf('[[env.hope.durable_objects.bindings]]\nname = "ISSUER_CLOCK"')), /ISSUER|FINALITY/);
  assert.equal(stageIssuerHost(staged, host), staged);
});

test('no secret and no testing switch is ever staged, and a value already there under another setting stops the build', () => {
  const staged = stageIssuerHost(vault, host);
  assert.deepEqual([...ISSUER_HOST_SECRETS], ['COMMONS_RPC_URL']);
  for (const secret of [...ISSUER_HOST_SECRETS, 'RPC_URL =', 'AKCS_BEARER', 'ISSUER_ENROLMENT']) assert.ok(!staged.includes(secret), secret);
  assert.throws(() => stageIssuerHost(staged, { ...host, observerUrl: 'https://other.example' }), /conflicting_issuer_host_setting/);
  assert.throws(() => stageIssuerHost(staged, { ...host, townFinalityService: 'other-finality' }), /conflicting_issuer_host_service/);
  assert.throws(() => stageIssuerHost(vault.replace('ESTATE_ID = "hope"', 'ESTATE_ID = "hope"\nISSUER_ENROLMENT = "open"'), host), /enrolment_switch_is_the_operators/);
  assert.throws(() => stageIssuerHost(vault + '[[env.hope.durable_objects.bindings]]\nname = "ISSUER_CLOCK"\nclass_name = "Other"\n', host), /conflicting_issuer_clock/);
  assert.throws(() => stageIssuerHost(vault, { ...host, observerUrl: 'http://observer.example' }), /invalid_issuer_host/);
  assert.throws(() => stageIssuerHost(vault, { ...host, commonsFinalityUrl: 'https://finality.commons.example/v1/head' }), /invalid_issuer_host/);
  assert.throws(() => stageIssuerHost(vault, { ...host, senderService: 'town-finality' }), /invalid_issuer_host/);
  // An estate whose vault has another name binds that vault, never a guessed one.
  assert.match(stageIssuerHost(vault, { ...host, vaultService: 'older-vault' }), /binding = "ISSUER_PLACED"\nservice = "older-vault"/);
  assert.throws(() => stageIssuerHost(vault, { ...host, pins: { ...pins, estate: 'blue' } }), /invalid_issuer_host/);
  assert.throws(() => stageIssuerHost(vault, { ...host, pins: { ...pins, publicKeyJwk: { ...pins.publicKeyJwk, d: 'private' } } }), /invalid_issuer_host/);
  assert.throws(() => stageIssuerHost(vault, { ...host, estate: 'green', pins: { ...pins, estate: 'green' } }), /ambiguous_runtime_config/);
});
