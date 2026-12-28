// Spec 470. Home's ordinary holder ceremonies against a separate workshop.
// The workshop sees one release, no vault access and no delegation from Home.
import { expect } from 'vitest';
import type { Hex } from 'viem';
import { newAccountAnchorSalt, type AccountSigner } from '@agenticprimitives/verifiable-credentials/account';
import {
  createMembershipIntroduction, membershipDisclosure, signMembershipPresentation,
} from '@ap-home/shared/membership-exchange';

interface Workshop {
  challenge(input: {
    holder: string; pairingDigest: Hex; introduction: string; signTypedData: AccountSigner['signTypedData'];
  }): Promise<{ request: string; channelBinding: Hex }>;
  verify(input: object): Promise<{ result: string }>;
  close(): void;
}

export async function exerciseIndependentWorkshop(i: {
  action(command: object): Promise<Record<string, unknown> | null>;
  key: string; issuer: string; holder: string; workshopDid: string; chainId: number;
  agreementDigest: Hex; now(): number;
  openWorkshop(): Workshop | Promise<Workshop>;
  signTypedData: AccountSigner['signTypedData'];
  sign(digest: Hex): Promise<Hex>;
  custodyEpoch: number;
}) {
  const { action, key, issuer, holder, workshopDid, chainId, agreementDigest, now, sign, custodyEpoch } = i;
  const pairingDigest = newAccountAnchorSalt();
  const channel = { issuer, holder, 'verifier': workshopDid, chainId, agreementDigest };
  const intro = await createMembershipIntroduction({ ...channel, pairingDigest, now: now(), sign, custodyEpoch });
  const introduce = { action: 'introduce', introduction: intro.introduction };
  expect((await action(introduce))?.channelBinding === intro.channelBinding).toBe(true);
  expect(await action(introduce) === null).toBe(true);

  // Reopen across all three calls. Only request digests and deadlines persist.
  const workshop = async <T>(run: (service: Workshop) => Promise<T>) => {
    const service = await i.openWorkshop();
    try { return await run(service); }
    finally { service.close(); }
  };
  const challengeStart = performance.now();
  const { request, channelBinding } = await workshop(service => service.challenge({
    holder, pairingDigest, introduction: intro.introduction, signTypedData: i.signTypedData,
  }));
  const challengeMs = performance.now() - challengeStart;
  expect(channelBinding === intro.channelBinding).toBe(true);
  const ask = { key, request, channelBinding };
  expect(await action({ ...ask, action: 'review', channelBinding: newAccountAnchorSalt() }) === null).toBe(true);
  const review = await action({ ...ask, action: 'review' });
  if (!review || typeof review.credential !== 'string') throw Error('No checked private credential');
  const response = { ...channel, request, channelBinding, credential: review.credential, now: now() };
  const { releaseDigest } = membershipDisclosure(response);
  expect(review.releaseDigest === releaseDigest && !Object.hasOwn(review, 'opening')).toBe(true);
  expect(await action({ ...ask, action: 'approve', releaseDigest: newAccountAnchorSalt() }) === null).toBe(true);
  expect((await action({ ...ask, action: 'approve', releaseDigest }))?.approved).toBe(true);
  const releaseStart = performance.now();
  const presentation = await signMembershipPresentation({ ...response, sign, custodyEpoch });
  const present = { ...ask, action: 'present', presentation };
  const released = await action(present);
  const releaseMs = performance.now() - releaseStart;
  if (!released) throw Error('No approved presentation');
  expect(Object.keys(released).sort()).toEqual(['channelBinding', 'opening', 'presentation', 'request']);
  expect(await action(present) === null).toBe(true);
  const verifyStart = performance.now();
  expect((await workshop(service => service.verify(released))).result).toBe('valid');
  const verifyMs = performance.now() - verifyStart;
  expect((await workshop(service => service.verify(released))).result).toBe('invalid');
  return { challengeMs, releaseMs, verifyMs };
}
