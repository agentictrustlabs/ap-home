import { describe, expect, it } from 'vitest';
import { decodeFunctionData, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  APPROVED_DIGEST_SENTINEL, DEFAULT_SUBSET_HANDLERS, ISSUANCE_RAR_TYPE, ROOT_AUTHORITY, hashDelegation, intentDigest, isStandingWire,
  issuanceIntent, readGrant, readMandate, type Delegation, type IssuanceStepV1,
} from '@agenticprimitives/delegation';
import {
  ISSUANCE_STANDING_SECONDS, buildIssuanceStanding, deriveIssuanceChild, estateIssuanceScope, parseIssuanceStanding, standingPinsOf,
} from '../src/evidence/issuance-standing.js';
import { ESTATE_CREDENTIAL_TYPES } from '../src/estate-credential-types.js';

const a = (value: string) => ('0x' + value.repeat(40)) as Address;
const enforcers = { delegationManager: a('1'), digestBinding: a('2'), timestamp: a('3'), allowedMethods: a('4'), allowedTargets: a('5'), value: a('6') };
const issuer = a('a'), actor = a('b');
const approverKey = privateKeyToAccount(generatePrivateKey());
const homeOrigin = 'https://home.example';
const issuerKeyId = 'issuer-key:vc-jose:pilot-connect-1';
const input = { issuer, approver: approverKey.address, homeOrigin, issuerKeyId, audience: 'akcs-evidence', chainId: 41, delegationManager: enforcers.delegationManager, enforcers };
const now = () => Math.floor(Date.now() / 1000);
const wireOf = (w: Record<string, unknown>) => ({ ...w, salt: BigInt(String(w.salt)) }) as unknown as Delegation;
const stepFor = (key: 'member' | 'email', credentialDigest = ('0x' + '9'.repeat(64)) as Hex): IssuanceStepV1 => {
  const { definitionDigest, policyDigest } = ESTATE_CREDENTIAL_TYPES[key].profile(homeOrigin).pins;
  return { credentialDigest, credentialTypeDigest: definitionDigest, policyDigest, issuerKeyId, audience: 'akcs-evidence', ruleId: ESTATE_CREDENTIAL_TYPES[key].ruleId };
};

describe('the estate issuer’s standing wire', () => {
  it('names both rows, the facet, the audience and both rules, for 30 days, with no intent binding', () => {
    const s = buildIssuanceStanding(input);
    const delegation = wireOf(s.standing.wire);
    expect(delegation).toMatchObject({ delegator: issuer, delegate: approverKey.address, authority: ROOT_AUTHORITY, signature: APPROVED_DIGEST_SENTINEL });
    expect(isStandingWire(delegation, enforcers.digestBinding)).toBe(true);
    const grant = readGrant(delegation, ISSUANCE_RAR_TYPE, enforcers, DEFAULT_SUBSET_HANDLERS)!;
    const scope = estateIssuanceScope(homeOrigin);
    expect(scope.ruleIds).toEqual(['custody-now-v1', 'mailbox-challenge-v1']);
    expect(scope.types).toHaveLength(2);
    expect(JSON.parse(String(grant.limits!.types))).toEqual(scope.types.map(t => t.credentialTypeDigest + ':' + t.policyDigest));
    expect(JSON.parse(String(grant.limits!.ruleIds))).toEqual(scope.ruleIds);
    expect(JSON.parse(String(grant.limits!.issuerKeyIds))).toEqual([issuerKeyId]);
    expect(JSON.parse(String(grant.limits!.audiences))).toEqual(['akcs-evidence']);
    expect((grant.locations ?? []).map(l => l.toLowerCase())).toEqual([issuer]);
    expect(s.validUntil - now()).toBeGreaterThan(ISSUANCE_STANDING_SECONDS - 5);
    expect(s.validUntil - now()).toBeLessThanOrEqual(ISSUANCE_STANDING_SECONDS);
    // Alone it is a capability, never a mandate for a credential.
    expect(readMandate(delegation, ISSUANCE_RAR_TYPE, enforcers, DEFAULT_SUBSET_HANDLERS)).toBeNull();
  });

  it('gives the one approval call, the revocation call and the pins for the hash of the wire', () => {
    const s = buildIssuanceStanding({ ...input, salt: 7n });
    expect(s.standingHash).toBe(hashDelegation(wireOf(s.standing.wire), 41, enforcers.delegationManager));
    expect(s.pins).toEqual({ standingHash: s.standingHash, approver: approverKey.address.toLowerCase() });
    const abi = [{ type: 'function', name: 'approveDigest', stateMutability: 'nonpayable', inputs: [{ name: 'digest', type: 'bytes32' }], outputs: [] },
      { type: 'function', name: 'revokeDigest', stateMutability: 'nonpayable', inputs: [{ name: 'digest', type: 'bytes32' }], outputs: [] }] as const;
    // A self-call of the issuer agent with no value: one user operation.
    expect(s.approve).toMatchObject({ to: issuer, value: 0n });
    expect(decodeFunctionData({ abi, data: s.approve.data })).toEqual({ functionName: 'approveDigest', args: [s.standingHash] });
    expect(decodeFunctionData({ abi, data: s.revoke.data })).toEqual({ functionName: 'revokeDigest', args: [s.standingHash] });
    // Another salt is another wire, another hash and other pins.
    expect(buildIssuanceStanding({ ...input, salt: 8n }).standingHash).not.toBe(s.standingHash);
  });

  it('refuses an approver that is the issuer, a missing facet or audience, and a window over 30 days', () => {
    for (const bad of [{ approver: issuer }, { issuerKeyId: 'device-key:x' }, { audience: '' }, { chainId: 0 },
      { validForSeconds: ISSUANCE_STANDING_SECONDS + 1 }, { validForSeconds: 60 }, { homeOrigin: 'http://home.example' }])
      expect(() => buildIssuanceStanding({ ...input, ...bad })).toThrow();
  });

  it('is read back only when it is the wire its reference names', () => {
    const s = buildIssuanceStanding(input);
    const read = parseIssuanceStanding(JSON.stringify(s.standing));
    expect(standingPinsOf(read)).toEqual(s.pins);
    const other = buildIssuanceStanding(input);
    for (const bad of [{ ...s.standing, ref: other.standingHash }, { ...s.standing, wire: { ...s.standing.wire, delegate: actor } },
      { ...s.standing, wire: { ...s.standing.wire, signature: '0x' } }, { ...s.standing, capability: 'treasury.payment.execute' }, 'not json', null])
      expect(() => parseIssuanceStanding(typeof bad === 'string' ? bad : JSON.stringify(bad))).toThrow('issuance_standing_invalid');
  });
});

describe('the child for one credential', () => {
  const sign = (digest: Hex) => approverKey.sign({ hash: digest });
  it('is from the approver to the issuer actor, bound to the credential’s digest, for 300 seconds', async () => {
    const s = buildIssuanceStanding(input);
    for (const key of ['member', 'email'] as const) {
      const step = stepFor(key);
      const at = now();
      const out = await deriveIssuanceChild(s.standing, { actor, step, now: at }, sign);
      if (!out.ok) throw Error(out.reason);
      const child = wireOf(out.wire);
      expect(child).toMatchObject({ delegator: approverKey.address, delegate: actor, authority: s.standingHash });
      expect(out.standing).toEqual(s.standing.wire);
      const mandate = readMandate(child, ISSUANCE_RAR_TYPE, enforcers, DEFAULT_SUBSET_HANDLERS)!;
      expect(mandate.intentDigest).toBe(intentDigest(issuanceIntent(step)));
      expect(mandate.validUntil - mandate.validAfter!).toBe(300);
      expect(mandate.validAfter).toBe(at - 5);
      expect(JSON.parse(String(mandate.limits!.ruleIds))).toEqual([ESTATE_CREDENTIAL_TYPES[key].ruleId]);
      expect(out.childRef).toBe(hashDelegation(child, 41, enforcers.delegationManager));
    }
  });

  it('is not derived for a type, policy, facet, audience or rule the standing wire does not name', async () => {
    const s = buildIssuanceStanding(input);
    const member = stepFor('member'), email = stepFor('email');
    for (const step of [{ ...member, policyDigest: email.policyDigest }, { ...member, credentialTypeDigest: email.credentialTypeDigest },
      { ...member, issuerKeyId: 'issuer-key:vc-jose:other-connect-1' }, { ...member, audience: 'another-key-service' }, { ...member, ruleId: 'roster-v1' }])
      expect((await deriveIssuanceChild(s.standing, { actor, step, now: now() }, sign)).ok).toBe(false);
  });
});
