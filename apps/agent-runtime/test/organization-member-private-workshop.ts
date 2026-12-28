// T23. The independent workshop learns only what the holder approves over a
// protected session. Simulate a restart between each operation on its ledger.
import { expect } from 'vitest';
import type { Hex } from 'viem';
import { newAccountAnchorSalt, type AccountSigner } from '@agenticprimitives/verifiable-credentials/account';
import type { BoundMembershipEnrollment } from '@ap-home/shared/membership-exchange';
import { createPrivateMembershipClient } from '../../home/src/home/private-membership.js';

interface Workshop {
  challenge(input: object): Promise<{ request: string; channelBinding: Hex }>;
  verify(input: object): Promise<{ result: string }>;
  close(): void;
}

export async function exercisePrivateWorkshop(i: {
  plan: BoundMembershipEnrollment; action(command: object): Promise<Record<string, unknown> | null>;
  key: string; issuer: string; holder: string; workshopDid: string; agreementDigest: Hex; now(): number;
  openWorkshop(): Workshop | Promise<Workshop>; signTypedData: AccountSigner['signTypedData'];
  sign(digest: Hex): Promise<Hex>; unchanged(): Promise<void>; deploy(): Promise<void>; rotate(): Promise<void>;
}) {
  const { plan, action, key, holder, issuer, workshopDid, agreementDigest, now, sign, signTypedData } = i;
  const approvals = new Set<Hex>();
  const client = createPrivateMembershipClient({
    holder, issuer, workshopDid, plan, agreementDigest, now, sign, send: action,
    async approve(review) {
      if (approvals.has(review.releaseDigest)) return null;
      approvals.add(review.releaseDigest);
      return review.releaseDigest;
    },
  });
  const workshop = async <T>(run: (service: Workshop) => Promise<T>) => {
    const service = await i.openWorkshop();
    try { return await run(service); }
    finally { service.close(); }
  };
  expect(await action({ action: 'check', key }) === null).toBe(true);
  expect((await client.check(key))?.result).toBe('valid');
  async function release() {
    const pairingDigest = newAccountAnchorSalt();
    const intro = await client.introduce(pairingDigest);
    if (!intro) throw Error('Missing private introduction');
    const invite = { holder, pairingDigest, introduction: intro.introduction, signTypedData };
    await expect(workshop(w => w.challenge(invite))).rejects.toThrow('holder_wrapper');
    const question = await workshop(w => w.challenge({ ...invite, wrapper: intro.wrapper }));
    expect(question.channelBinding === intro.channelBinding).toBe(true);
    const reply = await client.present({ key, ...question });
    if (!reply) throw Error('Missing private release');
    // A valid introduction cannot substitute for the presentation signature.
    expect((await workshop(w => w.verify({ ...reply, wrapper: intro.wrapper }))).result).toBe('invalid');
    return reply;
  }
  const first = await release();
  expect((await workshop(w => w.verify(first))).result).toBe('valid');
  expect((await workshop(w => w.verify(first))).result).toBe('invalid');
  const pending = await release(), retired = await release();
  expect(approvals.size).toBe(6);
  await i.unchanged();
  await i.deploy();
  expect((await workshop(w => w.verify(pending))).result).toBe('valid');
  await i.rotate();
  expect((await workshop(w => w.verify(retired))).result).toBe('invalid');
}
