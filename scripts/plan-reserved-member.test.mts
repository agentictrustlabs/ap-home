import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { decodeFunctionData, parseAbi } from 'viem';
import type { Delegation } from '@agenticprimitives/delegation';
import { reservedTerms as ap1 } from '../apps/shared/src/person-access.ts';
import { reservedStanding } from '../apps/agent-runtime/src/evidence/estate-badge.ts';
import { authorityConfig } from '../apps/agent-runtime/src/evidence/authority.ts';
import { estateSignerConfig } from '../apps/agent-runtime/src/evidence/estate-signer.ts';
import { parseIssuanceStanding } from '../apps/agent-runtime/src/evidence/issuance-standing.ts';
import { planReservedMember, publicInputs, writePlan } from './plan-reserved-member.mts';

const checkout = publicInputs();
const original = (worker: string, key: string) => JSON.parse(new RegExp('^' + key + " = '(.*)'$", 'm').exec(worker)![1]!);
const abi = parseAbi(['function approveDigest(bytes32)', 'function revokeDigest(bytes32)']);
const replace = (worker: string, key: string, json: string) =>
  worker.replace(new RegExp('^' + key + ' = .+$', 'm'), () => key + " = '" + json + "'");

// Exercise both installation and renewal regardless of which state is checked in.
function withoutReserved(worker: string, key: 'AUTHORITY_CONFIG' | 'SIGNER_CONFIG') {
  const config = original(worker, key);
  const ordinary = (entry: { profile?: string }) => entry.profile !== 'reserved';
  if (key === 'AUTHORITY_CONFIG') config.facets = config.facets.filter(ordinary);
  else config.issue.types = config.issue.types.filter(ordinary);
  return replace(worker, key, JSON.stringify(config)).replace(/^ISSUANCE_RESERVED_STANDING = .+$/m, '');
}
const input = {
  estate: checkout.estate, reserved: undefined,
  authority: withoutReserved(checkout.authority, 'AUTHORITY_CONFIG'),
  approver: withoutReserved(checkout.approver, 'AUTHORITY_CONFIG'),
  signer: withoutReserved(checkout.signer, 'SIGNER_CONFIG'),
};

function installed(plan: ReturnType<typeof planReservedMember>) {
  const patch = plan['approver.vars.json'];
  return {
    estate: input.estate, reserved: JSON.stringify(JSON.parse(patch.ISSUANCE_RESERVED_STANDING), null, 2),
    authority: replace(input.authority, 'AUTHORITY_CONFIG', plan['authority.vars.json'].AUTHORITY_CONFIG),
    approver: replace(input.approver, 'AUTHORITY_CONFIG', patch.AUTHORITY_CONFIG) +
      "\nISSUANCE_RESERVED_STANDING = '" + patch.ISSUANCE_RESERVED_STANDING + "'\n",
    signer: replace(input.signer, 'SIGNER_CONFIG', plan['signer.vars.json'].SIGNER_CONFIG),
  };
}

test('one additive AP1 policy and one new grant, original email and membership untouched at every authority', () => {
  const plan = planReservedMember(input), approval = plan['approval.json'];
  assert.equal(approval.issuer, ap1.issuer);
  assert.equal(approval.chainId, 3432073);
  assert.equal(approval.policyDigest, ap1.policyDigest);
  assert.equal(approval.definitionDigest, ap1.definitionDigest);
  assert.equal(approval.ruleId, 'reserved-control-v2');
  assert.deepEqual(Object.keys(plan['authority.vars.json']), ['AUTHORITY_CONFIG']);
  assert.deepEqual(Object.keys(plan['approver.vars.json']), ['AUTHORITY_CONFIG', 'ISSUANCE_RESERVED_STANDING']);
  assert.deepEqual(Object.keys(plan['signer.vars.json']), ['SIGNER_CONFIG']);
  const newStanding = { standingHash: approval.standingHash, approver: approval.approver };
  for (const name of ['authority', 'approver'] as const) {
    const before = original(input[name], 'AUTHORITY_CONFIG');
    const after = authorityConfig.parse(JSON.parse(plan[(name + '.vars.json') as 'authority.vars.json' | 'approver.vars.json'].AUTHORITY_CONFIG));
    const member = before.facets.find((f: { credentialType: string }) => f.credentialType === 'urn:ap:EstateMembership');
    assert.equal(member.standing.approver, approval.approver);
    assert.notEqual(member.standing.standingHash, approval.standingHash);
    assert.notEqual(member.badge.policyDigest, approval.policyDigest);
    assert.deepEqual(after.facets.pop(), { ...member, profile: 'reserved', standing: newStanding,
      badge: { ...member.badge, policyDigest: approval.policyDigest } });
    assert.deepEqual(after, before);
  }
  const before = original(input.signer, 'SIGNER_CONFIG');
  const signer = plan['signer.vars.json'].SIGNER_CONFIG;
  estateSignerConfig(signer);
  const after = JSON.parse(signer);
  const type = before.issue.types.find((t: { credentialType: string }) => t.credentialType === 'urn:ap:EstateMembership');
  assert.deepEqual(after.issue.types.pop(), { ...type, profile: 'reserved', standing: newStanding,
    badge: { ...type.badge, policyDigest: approval.policyDigest } });
  assert.deepEqual(after, before);
});

test('renewal replaces one exact reserved grant in all three Workers and leaves ordinary issuance untouched', () => {
  const first = planReservedMember(input);
  const active = installed(first);
  const previous = first['approval.json'].standingHash;
  const next = planReservedMember(active);
  const fresh = next['approval.json'].standingHash;
  assert.notEqual(previous, fresh);
  assert.equal(parseIssuanceStanding(next['approver.vars.json'].ISSUANCE_RESERVED_STANDING).ref, fresh);
  for (const key of ['authority.vars.json', 'approver.vars.json', 'signer.vars.json'] as const) {
    const config = (plan: typeof first) => key === 'signer.vars.json' ? plan[key].SIGNER_CONFIG : plan[key].AUTHORITY_CONFIG;
    assert.deepEqual(JSON.parse(config(next)), JSON.parse(config(first).replace(previous, fresh)));
  }
  assert.deepEqual(active, installed(first));
  assert.notEqual(planReservedMember(installed(next))['approval.json'].standingHash, fresh);
  if (checkout.reserved) assert.notEqual(planReservedMember(checkout)['approval.json'].standingHash,
    parseIssuanceStanding(checkout.reserved).ref);
});

test('renewal refuses a missing wire, a partial rollout, mixed grants or a duplicate in any Worker', () => {
  const active = installed(planReservedMember(input));
  const other = installed(planReservedMember(input));
  for (const key of ['authority', 'approver', 'signer', 'reserved'] as const) {
    assert.throws(() => planReservedMember({ ...active, [key]: input[key] }));
    assert.throws(() => planReservedMember({ ...input, [key]: active[key] }));
    assert.throws(() => planReservedMember({ ...active, [key]: other[key] }));
  }
  for (const role of ['authority', 'approver', 'signer'] as const) {
    const key = role === 'signer' ? 'SIGNER_CONFIG' : 'AUTHORITY_CONFIG';
    const config = original(active[role], key);
    const rows = config.facets ?? config.issue.types;
    rows.push(rows.at(-1));
    assert.throws(() => planReservedMember({ ...active, [role]: replace(active[role], key, JSON.stringify(config)) }));
    assert.throws(() => planReservedMember({ ...active, [role]: active[role] + '\n"ISSUANCE_RESERVED_STANDING" = \'{}\'\n' }));
  }
  assert.throws(() => planReservedMember({ ...active, reserved: '' }));
  assert.throws(() => planReservedMember({ ...active, reserved: active.estate }));
  assert.throws(() => planReservedMember({ ...active, approver: other.approver, reserved: other.reserved }));
});

test('renewal rejects matching wire copies with altered terms, metadata or a deployed grant', () => {
  const active = installed(planReservedMember(input));
  const current = JSON.parse(active.reserved);
  for (const bad of [
    { ...current, requirement: { ...current.requirement, validUntil: current.requirement.validUntil + 1 } },
    { ...current, wire: { ...current.wire, salt: '1' } },
    { ...current, unreviewed: true },
    original(active.approver, 'ISSUANCE_STANDING'),
  ]) {
    const reserved = JSON.stringify(bad);
    const approver = replace(active.approver, 'ISSUANCE_RESERVED_STANDING', reserved);
    assert.throws(() => planReservedMember({ ...active, approver, reserved }));
  }
});

test('the exact smart account self-calls cover only reserved-control-v2 and its policy', () => {
  const plan = planReservedMember(input), approval = plan['approval.json'];
  const fresh = parseIssuanceStanding(plan['approver.vars.json'].ISSUANCE_RESERVED_STANDING);
  const prior = parseIssuanceStanding(original(input.approver, 'ISSUANCE_STANDING'));
  assert.equal(fresh.ref, approval.standingHash);
  assert.equal(fresh.wire.delegate, approval.approver);
  assert.equal(fresh.wire.delegator, ap1.issuer);
  assert.equal(fresh.chainId, ap1.chainId);
  assert.equal(fresh.requirement.validAfter, approval.validAfter);
  assert.equal(fresh.requirement.validUntil, approval.validUntil);
  assert.deepEqual(fresh.enforcers, prior.enforcers);
  assert.notEqual(fresh.ref, prior.ref);
  const { issue } = estateSignerConfig(plan['signer.vars.json'].SIGNER_CONFIG);
  const wire = { ...fresh.wire, salt: BigInt(String(fresh.wire.salt)) } as unknown as Delegation;
  const step = { credentialTypeDigest: ap1.definitionDigest, policyDigest: ap1.policyDigest, ruleId: approval.ruleId,
    audience: issue.evidence.audience, issuerKeyId: issue.keyId, credentialDigest: fresh.ref };
  assert.equal(reservedStanding(wire, fresh.enforcers, step), true);
  assert.equal(reservedStanding(wire, fresh.enforcers, { ...step, ruleId: 'custody-now-v1' }), false);
  assert.equal(reservedStanding(wire, fresh.enforcers, { ...step, ruleId: 'mailbox-challenge-v1' }), false);
  for (const operation of ['approve', 'revoke'] as const) {
    const call = approval[operation];
    assert.equal(call.to, ap1.issuer);
    assert.equal(call.value, '0');
    const decoded = decodeFunctionData({ abi, data: call.data });
    assert.equal(decoded.functionName, operation + 'Digest');
    assert.deepEqual(decoded.args, [approval.standingHash]);
  }
  assert.notEqual(approval.standingHash, planReservedMember(input)['approval.json'].standingHash);
});

test('mismatched pins, unreviewed variables, duplicate grants and malformed public inputs fail before output', () => {
  const record = JSON.parse(input.estate);
  for (const change of [
    { authority: input.authority.replace(ap1.definitionDigest, ap1.policyDigest) },
    { signer: input.signer.replace(ap1.issuer, '0x' + '12'.repeat(20)) },
    { signer: input.signer.replace('"kms":', '"secret":"x","kms":') },
    { approver: input.approver.replace(record.approver.keyId, 'invalid') },
    { approver: input.approver + '\nISSUANCE_RESERVED_STANDING = \'{}\'\n' },
    { authority: input.authority + '\nAUTHORITY_CONFIG = \'{}\'\n' },
    { estate: input.estate.replace(record.standing.standingHash, ap1.policyDigest) },
  ]) assert.throws(() => planReservedMember({ ...input, ...change }));
});

test('writes an exclusive private folder, rejects repository paths, symlink aliases and execution flags', t => {
  const parent = mkdtempSync(join(tmpdir(), 'ap1-policy-test-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const out = join(parent, 'review');
  const root = resolve(import.meta.dirname, '..');
  symlinkSync(root, join(parent, 'alias'), 'dir');
  assert.throws(() => writePlan(['--estate', 'ap1-estate', '--dir', out, '--send']));
  assert.throws(() => writePlan(['--estate', 'ap1-estate', '--dir', 'relative']));
  assert.throws(() => writePlan(['--estate', 'ap1-estate', '--dir', join(parent, 'alias', 'scripts')]), /outside/);
  assert.throws(() => writePlan(['--estate', 'ap1-estate', '--dir', join(root, 'scripts')]), /outside/);
  writePlan(['--estate', 'ap1-estate', '--dir', out]);
  assert.equal(statSync(out).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(out).sort(), ['approval.json', 'approver.vars.json', 'authority.vars.json', 'signer.vars.json']);
  for (const file of readdirSync(out)) assert.equal(statSync(join(out, file)).mode & 0o777, 0o600);
  const approval = readFileSync(join(out, 'approval.json'), 'utf8');
  assert.throws(() => writePlan(['--estate', 'ap1-estate', '--dir', out]), /EEXIST/);
  assert.equal(readFileSync(join(out, 'approval.json'), 'utf8'), approval);
  assert.deepEqual(publicInputs(), checkout);
});
