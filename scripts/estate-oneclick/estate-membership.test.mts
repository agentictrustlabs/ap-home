import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MEMBERSHIP_CALLER_SECRET, membershipServices, membershipWorkerConfigs, stageMembershipBindings } from './estate-membership.mts';

const toml = '[env.hope]\nname = "hope-runtime"\n[env.hope.vars]\nESTATE_ID = "hope"\n' +
  '[env.blue]\nname = "blue-runtime"\n[env.blue.vars]\nESTATE_ID = "blue"\n[[env.blue.services]]\nbinding = "ESTATE_MEMBERSHIP_ISSUER"\nservice = "blue-membership-issuer"\n';

test('the builder stages this estate’s two private bindings once, and never another estate’s service', () => {
  const staged = stageMembershipBindings(toml, 'hope');
  assert.match(staged, /\[\[env\.hope\.services\]\]\nbinding = "ESTATE_MEMBERSHIP_ISSUER"\nservice = "hope-membership-issuer"/);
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

test('both Workers are private: no route, no public host, and only the pinned bindings', () => {
  const input = { estate: 'hope', runtime: 'hope-runtime', vpcServiceId: '0b0d5b7e-5a57-4c0e-9d43-2f5a3f1b9c11', accreditationService: 'town-accreditation',
    vars: { CHAIN_ID: '22', BROKER_ISS: 'https://home.example', ISSUER: '{}' },
    trustPins: { accreditation: { uid: '0x' + 'a'.repeat(64), chainId: 22 }, rootDigest: '0x' + 'b'.repeat(64) } };
  const { issuer, trust } = membershipWorkerConfigs(input);
  for (const c of [issuer, trust]) assert.deepEqual([c.workers_dev, c.preview_urls, c.routes], [false, false, []]);
  assert.deepEqual(issuer.vpc_services, [{ binding: 'MEMBERSHIP_VPC', service_id: input.vpcServiceId }]);
  assert.equal('vars' in issuer, false);
  assert.deepEqual(JSON.parse(trust.vars.ESTATE_MEMBERSHIP_TRUST_PINS), input.trustPins);
  assert.deepEqual(trust.services, [{ binding: 'MEMBERSHIP_ACCREDITATION', service: 'town-accreditation' }]);
  assert.throws(() => membershipWorkerConfigs({ ...input, accreditationService: 'hope-runtime' }), /invalid_membership_installation/);
  assert.throws(() => membershipWorkerConfigs({ ...input, vpcServiceId: 'x' }), /invalid_membership_installation/);
  assert.throws(() => membershipWorkerConfigs({ ...input, trustPins: { ...input.trustPins, rootDigest: '0x' + '0'.repeat(64) } }), /invalid_membership_installation/);
});
