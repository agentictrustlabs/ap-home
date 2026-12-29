// Spec 470. Generate all three Workers offline, through their ordinary
// templates. No production credentials, operator inputs or chain access.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Address } from 'viem';
import { authorityConfig } from '../../apps/agent-runtime/src/evidence/authority.ts';
import { estateSignerConfig } from '../../apps/agent-runtime/src/evidence/estate-signer.ts';
import { buildIssuanceStanding, parseIssuanceStanding } from '../../apps/agent-runtime/src/evidence/issuance-standing.ts';
import { estateCredentialRowsAt } from '../../apps/agent-runtime/src/estate-credential-types.ts';
import { reservedTerms as ap1 } from '../../apps/shared/src/person-access.ts';
import { issuanceWorkerConfigs, parseIssuanceRecord, stationAuthorityOf, type IssuanceFacts } from './estate-issuance-steps.mts';
import { readWorkerSettings } from '../lib/estate-rules.mts';
import { signerConfigOf, signerWorkerConfig } from './estate-direct-signing.mts';
import { withReservedStanding } from './estate-reserved-standing.mts';

const worker = (role: string) => readWorkerSettings('apps/agent-runtime/wrangler.ap1-estate-issuance-' + role + '.toml');
const input = {
  approver: worker('approver'), authority: worker('authority'), signer: worker('signer'),
  estate: readFileSync('estates/ap1-estate.issuance.json', 'utf8'),
};
const value = (toml: string, key: string) => new RegExp('^' + key + " = '(.*)'$", 'm').exec(toml)![1]!;
const authority = authorityConfig.parse(JSON.parse(value(input.authority, 'AUTHORITY_CONFIG')));
const signer = JSON.parse(value(input.signer, 'SIGNER_CONFIG'));
const record = parseIssuanceRecord(input.estate, ap1.estate);
const facts: IssuanceFacts = {
  estate: ap1.estate, chainId: ap1.chainId, homeOrigin: ap1.iss, tenantId: authority.tenantId,
  actor: signer.issue.actor, issuer: JSON.parse(value(input.approver, 'ISSUER')), record,
  evidence: signer.issue.evidence, enforcers: authority.enforcers,
  issuerCallerSha256: authority.callers[0]!.tokenHash.slice(2),
  types: estateCredentialRowsAt(ap1.iss).map(row => ({ typeId: row.typeId, ...row.profile(ap1.iss).pins })),
};
const template = (role: string) => readFileSync('apps/agent-runtime/wrangler.estate-' + role + '.toml', 'utf8');
const vpc = /service_id = "([^"]+)"/.exec(input.signer)![1]!;
const townEpoch = /TOWN_EPOCH = "([^"]+)"/.exec(input.signer)![1]!;
const shared = { townEpoch, publicFetch: true, townFinalityService: 'fr-town-2-finality' };
function rebuild(f: IssuanceFacts) {
  const pair = issuanceWorkerConfigs({ ...f, ...shared, runtime: 'ap1-estate-runtime', vault: 'ap1-estate-vault',
    accreditationService: 'fr-town-2-accreditation', accreditation: JSON.parse(value(input.approver, 'ACCREDITATION')),
    templates: { approver: template('approver'), authority: template('authority') }, signerService: 'ap1-estate-issuance-signer',
    akcs: { tenantId: f.tenantId, baseUrl: signer.kms.baseUrl },
    approverCallerSha256: JSON.parse(value(input.approver, 'APPROVER_CALLER')).tokenHash.slice(2),
    universalSignatureValidator: /UNIVERSAL_SIGNATURE_VALIDATOR = "([^"]+)"/.exec(input.approver)![1]!,
  });
  const station = stationAuthorityOf(f, { issuance: { evidence: f.evidence, vpcServiceId: vpc } }, undefined);
  const config = signerConfigOf({
    estate: f.estate, kmsBaseUrl: signer.kms.baseUrl, tenantId: signer.issue.tenantId,
    authorityPins: station.authority.pins, publication: signer.publication,
    release: { type: 'ap.release-signer.v1', vpcServiceId: vpc, estates: [],
      evidence: signer.issue.evidence, revision: signer.publication.pins.evidence },
    callers: f.record.callers!, issueCallerSha256: signer.callers.issue.tokenHash,
    publicationCallerSha256: signer.callers.publication.tokenHash, accreditors: {
      ...signer.accreditors, callerSha256: signer.callers.accreditors.map((c: { tokenHash: string }) => c.tokenHash),
    },
  });
  const key = signerWorkerConfig({ ...shared, template: template('signer'), estate: f.estate, config,
    releaseVpcServiceId: vpc, accountEmailRuntime: 'ap1-estate-runtime' });
  const authorityValue = value(pair.authority, 'AUTHORITY_CONFIG');
  const signerValue = value(key, 'SIGNER_CONFIG');
  authorityConfig.parse(JSON.parse(authorityValue));
  estateSignerConfig(signerValue);
  assert.equal(value(pair.approver, 'ISSUANCE_STANDING'), JSON.stringify(f.record.standing!.wire));
  assert.ok(!pair.authority.includes('ISSUANCE_RESERVED_STANDING') && !key.includes('ISSUANCE_RESERVED_STANDING'));
  return {
    'authority.vars.json': { AUTHORITY_CONFIG: authorityValue },
    'approver.vars.json': { AUTHORITY_CONFIG: value(pair.approver, 'AUTHORITY_CONFIG'),
      ...(pair.approver.includes('ISSUANCE_RESERVED_STANDING') ?
        { ISSUANCE_RESERVED_STANDING: value(pair.approver, 'ISSUANCE_RESERVED_STANDING') } : {}) },
    'signer.vars.json': { SIGNER_CONFIG: signerValue },
  };
}

const text = readFileSync('estates/ap1-estate.reserved-standing.json', 'utf8');
const approved = parseIssuanceStanding(text);
const patches = {
  'authority.vars.json': { AUTHORITY_CONFIG: value(input.authority, 'AUTHORITY_CONFIG') },
  'approver.vars.json': { AUTHORITY_CONFIG: value(input.approver, 'AUTHORITY_CONFIG'),
    ISSUANCE_RESERVED_STANDING: value(input.approver, 'ISSUANCE_RESERVED_STANDING') },
  'signer.vars.json': { SIGNER_CONFIG: value(input.signer, 'SIGNER_CONFIG') },
};

test('absent activation leaves only the original AP1 rows, byte-identical', () => {
  const baseline = rebuild(facts);
  for (const role of ['approver.vars.json', 'authority.vars.json'] as const) {
    const a = JSON.parse(patches[role].AUTHORITY_CONFIG);
    assert.equal(a.facets.pop().profile, 'reserved');
    assert.equal(baseline[role].AUTHORITY_CONFIG, JSON.stringify(a));
  }
  assert.equal(baseline['approver.vars.json'].ISSUANCE_RESERVED_STANDING, undefined);
  const s = JSON.parse(patches['signer.vars.json'].SIGNER_CONFIG);
  assert.equal(s.issue.types.pop().profile, 'reserved');
  assert.equal(baseline['signer.vars.json'].SIGNER_CONFIG, JSON.stringify(s));
});

test('both AP1 rebuilds reproduce each approved public variable exactly, without minting a new standing', () => {
  const enabled = withReservedStanding(facts, JSON.stringify(JSON.parse(text), null, 2));
  assert.deepEqual(rebuild(enabled), patches);
  assert.deepEqual(rebuild(enabled), patches);
  assert.equal(enabled.types.length, facts.types.length);
  assert.equal(enabled.reserved?.standing.standingHash, approved.ref);
  assert.throws(() => withReservedStanding(enabled, text));
});

test('a new ordinary membership and email approval leaves reserved membership unchanged', () => {
  const old = parseIssuanceStanding(record.standing!.wire);
  const renewed = buildIssuanceStanding({
    approver: approved.wire.delegate as Address, issuer: ap1.issuer, homeOrigin: ap1.iss, chainId: ap1.chainId,
    delegationManager: old.delegationManager, enforcers: old.enforcers,
    audience: facts.evidence.audience, issuerKeyId: signer.issue.keyId,
  });
  const next = { ...facts, record: { ...record, standing: { wire: JSON.parse(JSON.stringify(renewed.standing)),
    ...renewed.pins, validUntil: renewed.validUntil } } };
  const actual = rebuild(withReservedStanding(next, text));
  for (const key of Object.keys(actual) as (keyof typeof actual)[]) {
    const expected = JSON.stringify(patches[key]).replaceAll(old.ref, renewed.standingHash);
    assert.equal(JSON.stringify(actual[key]), expected);
  }
});

test('rejects another estate, broader grant, station route, drift, forged metadata and extra JSON', () => {
  const wire = JSON.parse(text);
  for (const invalid of [
    '', 'null', '{', JSON.stringify(text), JSON.stringify(record.standing!.wire), JSON.stringify({ standing: wire }),
    JSON.stringify({ ...wire, extra: 'unreviewed' }),
    JSON.stringify({ ...wire, wire: { ...wire.wire, extra: true } }),
    JSON.stringify({ ...wire, wire: { ...wire.wire, salt: '3' } }),
    JSON.stringify({ ...wire, requirement: { ...wire.requirement, validUntil: wire.requirement.validUntil + 1 } }),
    JSON.stringify({ ...wire, requirement: { ...wire.requirement, limits: { ...wire.requirement.limits, ruleIds: '[]' } } }),
    JSON.stringify({ ...wire, enforcers: { ...wire.enforcers, timestamp: wire.enforcers.allowedMethods } }),
  ]) assert.throws(() => withReservedStanding(facts, invalid));
  for (const invalid of [
    { estate: 'other' }, { chainId: 1 }, { homeOrigin: 'https://other.example' },
    { record: { ...record, signing: undefined } },
    { evidence: { ...facts.evidence, audience: 'other' } },
    { enforcers: { ...facts.enforcers, delegationManager: facts.enforcers.timestamp } },
    { types: facts.types.filter(t => t.typeId !== 'urn:ap:EstateMembership') },
  ]) assert.throws(() => withReservedStanding({ ...facts, ...invalid }, text));
});
