// S2 as the operator's step makes it for AP1, from the committed records only: no network, no key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseIssuanceRecord } from '../estate-oneclick/estate-issuance-steps.mts';
import { planOf, settingsText, type AccountEmailFacts, type Ground } from './account-email-plan.mts';

const record = parseIssuanceRecord(readFileSync('estates/ap1-estate.issuance.json', 'utf8'), 'ap1-estate');
const a = (c: string) => ('0x' + c.repeat(40)) as `0x${string}`, h = (c: string) => ('0x' + c.repeat(64)) as `0x${string}`;
const facts: AccountEmailFacts = { record, homeOrigin: 'https://ap1.agenticprimitives.net', chainId: 3432073, actor: a('5'), audience: 'akcs-pilot-evidence', approvedHashRegistry: a('4') };
const ground = { custodyEpoch: 1, chain: { chainId: 3432073, genesisHash: h('1'), registry: { address: a('2'), codeHash: h('3') }, approvedAccounts: { codeHashes: [h('4')], implementations: [a('3')] } } } as unknown as Ground;
const more = { custodian: a('8'), residents: [a('6'), a('6')], signerSha256: 'a'.repeat(64), statusSha256: 'b'.repeat(64) };

test('S2 is the one pair, the account key id and at most seven days, and S is untouched', () => {
  const before = JSON.stringify(record), plan = planOf(facts), { settings } = settingsText(facts, plan, ground, { ...more, until: plan.validUntil });
  assert.equal(settings.policyDigest, '0x6459b78da9a07c6573dda734caf4c87a812ba4f22d9e79fd5af66870cb625aef');
  assert.equal(settings.issuerKeyId, 'issuer-key:account:ap1-estate-connect-1');
  assert.equal(settings.approver, record.approver!.address);
  assert.ok(plan.validUntil - plan.validAfter <= 7 * 86_400);
  assert.notEqual(plan.standingHash, record.standing!.standingHash);
  assert.equal(JSON.stringify(record), before);
  assert.equal(plan.approve.to, plan.issuer);
  assert.equal(plan.approve.data, '0x436fd9e6' + plan.standingHash.slice(2));
  assert.equal(plan.revoke.data, '0x45226438' + plan.standingHash.slice(2));
  assert.equal(settings.residents.digests.length, 1);
});
test('the settings hold no resident\'s address, and refuse a list that outlives S2 or is empty', () => {
  const plan = planOf(facts), i = { ...more, until: plan.validUntil };
  assert.ok(!settingsText(facts, plan, ground, i).text.includes(more.residents[0]!));
  assert.throws(() => settingsText(facts, plan, ground, { ...i, until: plan.validUntil + 1 }));
  assert.throws(() => settingsText(facts, plan, ground, { ...i, residents: [] }));
  assert.throws(() => planOf({ ...facts, record: { type: record.type, estate: record.estate } }), /no standing approval/);
});
