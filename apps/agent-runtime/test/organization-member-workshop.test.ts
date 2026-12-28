// A workshop uses the received bytes and its own configured account readers.
// Here the readers observe test custodians and a synthetic finalized block.
// The private-batch pilot runs the same helper against the account contracts.
import { expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { recoverAddress } from 'viem';
import {
  accountCredentialBody, accountAnchorCommitment, accountDigest, encodeAccountObject, formatDidPkhEip155,
  newAccountAnchorSalt, secureAccountBody, type AccountAgreementPins, type AccountExchangePorts, type AccountSigner,
} from '@agenticprimitives/verifiable-credentials/account';
import { exerciseMembershipWorkshop } from './organization-member-workshop.js';

it.runIf(process.env.AP_ISSUER_CORE)('asks for one direct membership and refuses a replay after the workshop reopens', async () => {
  const chainId = 31337;
  const keys = new Map<string, string>();
  function agent(n: number): AccountSigner {
    const key = privateKeyToAccount(generatePrivateKey());
    const address = `0x${String(n).repeat(40)}` as const;
    keys.set(address, key.address);
    return { did: formatDidPkhEip155({ address, chainId }), custodyEpoch: 0, signTypedData: t => key.signTypedData(t) };
  }
  const org = agent(1), holder = agent(2), workshopSigner = agent(3);
  const issuer = org.did, organization = issuer.slice('did:pkh:'.length);
  const definitionDigest = accountDigest({ type: 'OrganizationMember' });
  const policyDigest = accountDigest({ issuer, organization, authority: 'direct' });
  const agreement: AccountAgreementPins = {
    chainId, digest: accountDigest({ policyDigest, definitionDigest }), termsContext: 'urn:ap:test:terms',
    clockSkewSeconds: 0, maxHeadAgeSeconds: 10, maxSubjectControlSeconds: 60, maxAnchorDelaySeconds: 60,
    definitions: [{ credentialType: 'OrganizationMember', claims: ['organization', 'member'], definitionDigest, policyDigest,
      acceptsClaims: c => c.organization === organization && c.member === true }],
  };
  const block = { number: 8n, hash: newAccountAnchorSalt(), timestamp: 1_800_000_000 };
  const body = accountCredentialBody({ agreement, definitionDigest, issuer, subject: holder.did, claims: { organization, member: true },
    validFrom: block.timestamp, validUntil: block.timestamp + 3600 });
  const credential = await secureAccountBody('ApCredentialV1', body, agreement.digest, org);
  const opening = newAccountAnchorSalt();
  const expected = accountAnchorCommitment({ issuer, agreementDigest: agreement.digest, salt: opening, securedDigest: accountDigest(credential) });
  const ports: Omit<AccountExchangePorts, 'consumeChallenge'> = {
    now: () => block.timestamp,
    accounts: { async readAccountSignature(q) {
      return { kind: 'smart-agent', block, custodyEpoch: 0,
        signatureValid: keys.get(q.address) === await recoverAddress({ hash: q.digest, signature: q.signature }) };
    } },
    async issuerTrust(q) { return q.issuer === issuer && q.policyDigest === policyDigest && q.definitionDigest === definitionDigest
      ? { kind: 'trusted' } : { kind: 'untrusted', reason: 'wrong_policy' }; },
    async issuanceAnchor(q) { return q.commitment === expected ? { kind: 'anchored', block } : { kind: 'absent' }; },
    async status() { return { kind: 'clear', block }; },
  };
  const timings = await exerciseMembershipWorkshop({
    issuer, holder, workshopSigner, definitionDigest, agreement, delivery: { credential: encodeAccountObject(credential), opening },
    portsForOpening(sidecar) {
      if (sidecar !== opening) throw Error('Mismatched private opening');
      return { anchorSalt: opening, ports };
    },
  });
  for (const ms of Object.values(timings)) expect(ms).toBeGreaterThan(0);
});
