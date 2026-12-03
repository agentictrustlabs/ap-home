// aims-w2 review F2: the demo steward's grant from each demo person was a 10-year, redeemable oversight delegation over
// three governance contracts. It is now the NARROWEST shape the on-chain stewardship fact can take with what exists — 30
// days (90 at most), exactly the two governance contracts the recogniser requires, value 0 — and this test pins both
// halves of that claim against the REAL recogniser (`chainStewardshipCheck`, the one the runtime's `stewardshipOver` uses)
// over the REAL faithchain deployment record: the grant is recognised; anything narrower is not.
// Stand-in: the chain reads behind the recogniser (code = a contract, the signature valid, not revoked).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chainStewardshipCheck } from '@agenticprimitives/context';
import { buildCaveat, encodeAllowedMethodsTerms } from '@agenticprimitives/delegation';
import { oversightCheckInputs } from '@ap-home/shared';
import { buildDemoStewardGrant, type ChainRecord } from '../../../scripts/demo-steward-grant.mts';
import { DEMO_STEWARD_GRANT_DAYS, DEMO_STEWARD_GRANT_MAX_DAYS, demoStewardGrantDays } from '../../../scripts/estate-shape.mts';

const record = JSON.parse(readFileSync(createRequire(import.meta.url).resolve('@agenticprimitives/contracts/deployments-json/faithchain'), 'utf8')) as ChainRecord & Record<string, string>;
const HER = '0x' + 'a'.repeat(40) as `0x${string}`;
const STEWARD = '0x' + '5'.repeat(40) as `0x${string}`;
const NOW = 1_796_300_000;
const recognise = (nowS: number) => chainStewardshipCheck({
  readContract: (async ({ functionName }: { functionName: string }) => (functionName === 'isRevoked' ? false : true)) as never,
  getCode: async () => '0x6080604052' as never,
  chainId: Number(record.chainId), delegationManager: record.delegationManager as `0x${string}`, validator: ('0x' + '9'.repeat(40)) as `0x${string}`,
  ...oversightCheckInputs({ allowedTargetsEnforcer: record.allowedTargetsEnforcer, timestampEnforcer: record.timestampEnforcer, valueEnforcer: record.valueEnforcer, agentRelationship: record.agentRelationship, agentNameRegistry: record.agentNameRegistry, permissionlessSubregistry: record.permissionlessSubregistry }),
  isRevokedAbi: [] as never, validatorAbi: [] as never, now: () => nowS,
} as never);
const grantOf = (days = DEMO_STEWARD_GRANT_DAYS) => buildDemoStewardGrant({ her: HER, steward: STEWARD, record, nowS: NOW, days, salt: 7n });
const signed = (g: ReturnType<typeof grantOf>['grant']) => ({ ...g, salt: g.salt.toString(), signature: '0x' + '11'.repeat(65) });

describe('F2 — the demo steward\'s grant is the narrowest stewardship fact that exists', () => {
  it('30 days by default, 90 at most; exactly the two governance contracts; value 0 — and the real recogniser accepts it', async () => {
    const { grant, validUntil, targets } = grantOf();
    expect(validUntil - NOW).toBe(30 * 86_400);
    expect(targets.map((t) => t.toLowerCase())).toEqual([record.agentRelationship.toLowerCase(), record.agentNameRegistry.toLowerCase()]);
    expect(grant.caveats).toHaveLength(3);
    expect(await recognise(NOW)({ org: HER, person: STEWARD, wire: signed(grant) })).toBe(true);
    expect(demoStewardGrantDays(undefined)).toBe(30);
    expect(demoStewardGrantDays('90')).toBe(DEMO_STEWARD_GRANT_MAX_DAYS);
  });
  it('NEGATIVE TWIN: the old 10-year lifetime is refused by the builder', () => {
    expect(() => demoStewardGrantDays('3650')).toThrow(/1 to 90/);
    expect(() => demoStewardGrantDays('0')).toThrow();
  });
  it('NEGATIVE TWIN: it lapses — past its window it is not stewardship (re-run the command to renew)', async () => {
    const { grant } = grantOf();
    expect(await recognise(NOW + 31 * 86_400)({ org: HER, person: STEWARD, wire: signed(grant) })).toBe(false);
  });
  it('WHY IT CANNOT BE NARROWER: scoped to methods, or to fewer targets, the real recogniser no longer calls it stewardship', async () => {
    const { grant } = grantOf();
    const methods = { ...grant, caveats: [...grant.caveats, buildCaveat(record.allowedMethodsEnforcer as `0x${string}`, encodeAllowedMethodsTerms(['0x00000000']))] };
    expect(await recognise(NOW)({ org: HER, person: STEWARD, wire: signed(methods) })).toBe(false);
    const fewer = buildDemoStewardGrant({ her: HER, steward: STEWARD, record: { ...record, agentNameRegistry: '' }, nowS: NOW, days: 30, salt: 7n });
    expect(await recognise(NOW)({ org: HER, person: STEWARD, wire: signed(fewer.grant) })).toBe(false);
  });
});
