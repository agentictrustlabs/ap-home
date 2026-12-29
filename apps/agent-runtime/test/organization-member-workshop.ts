// Spec 470 §5.4–5.5. Test-only consumer of a verified Home receipt. The workshop
// gets an introduction first, then only the approved VP and private opening.
// Load the built Spec 470 exchange and its restart-safe SQLite test store. The
// existing Home package pin lacks its one-use consent and replay APIs.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect } from 'vitest';
import type { Hex } from 'viem';
import {
  accountDigest, decodeAccountObject, encodeAccountObject, newAccountAnchorSalt, parseDidPkhEip155,
  type AccountAgreementPins, type AccountExchangePorts, type AccountRequestBody, type AccountSecured, type AccountSigner,
} from '@agenticprimitives/verifiable-credentials/account';

type Evidence = { anchorSalt: Hex; ports: Omit<AccountExchangePorts, 'consumeChallenge'> };
type Request = AccountSecured<AccountRequestBody>;
interface Workshop {
  issuer: string;
  agreement: AccountAgreementPins;
  definitionDigest: Hex;
  holder: AccountSigner;
  workshopSigner: AccountSigner;
  delivery: Readonly<{ credential: string; opening: string }>;
  /** Resolve the exact protected sidecar against each participant's own pins. */
  portsForOpening(opening: string, party: 'holder' | 'workshop'): Evidence | Promise<Evidence>;
  purpose?: string;
}

export async function exerciseMembershipWorkshop(i: Workshop) {
  const root = process.env.AP_ISSUER_CORE;
  if (!root) throw Error('Set AP_ISSUER_CORE to the built Spec 470 checkout');
  const fromCore = (file: string) => import(/* @vite-ignore */ pathToFileURL(resolve(root, 'packages', file)).href);
  const { accountExchange: suite, createAgentIntroduction, redeemAgentIntroduction, accountReleaseFor,
    accountReleaseDigest, createAccountReplayGuard } = await fromCore('verifiable-credentials/dist/account.js');
  const { replayLedger } = await fromCore('chain-state-viem/test/integration/membership-replay.ts');
  const { issuer, holder, workshopSigner, agreement, definitionDigest, purpose = 'workshop-admission' } = i;
  // The account request carries the workshop's DID. Its independent signature reader lives in ports.accounts.
  const audience = { 'verifier': workshopSigner.did } satisfies Pick<AccountRequestBody, 'verifier'>;
  const participants = [issuer, holder.did, workshopSigner.did];
  expect(new Set(participants).size).toBe(3);
  expect(participants.every(d => parseDidPkhEip155(d)?.chainId === agreement.chainId)).toBe(true);
  const credential = decodeAccountObject(i.delivery.credential);
  if (!credential) throw Error('Expected the exact signed bytes saved by the holder');
  const subject = credential.credentialSubject as Record<string, unknown>;
  expect(credential.issuer === issuer && subject.id === holder.did &&
    subject.organization === issuer.slice('did:pkh:'.length) && subject.member === true &&
    Object.keys(subject).length === 3 && (credential.type as string[])[1] === 'OrganizationMember').toBe(true);
  const { ports, anchorSalt } = await i.portsForOpening(i.delivery.opening, 'holder');
  const now = () => ports.now();
  const held = await suite.verifyAccountCredential({ credential, issuer, subject: holder.did, agreement, definitionDigest, anchorSalt, ports });
  expect(held.result).toBe('valid');

  // Reopen on every request and decision. SQLite retains only opaque digests
  // and deadlines. The verifier retains its own signed request in the fixture.
  const dir = mkdtempSync(join(tmpdir(), 'ap-workshop-'));
  const withLedger = async <T>(action: (guard: ReturnType<typeof createAccountReplayGuard>) => Promise<T>) => {
    const db = replayLedger(join(dir, 'requests.sqlite'));
    try { return await action(createAccountReplayGuard(db.store, now)); }
    finally { db.close(); }
  };

  async function challenge() {
    const pairing = { method: 'pkh', agreement, from: holder.did, to: workshopSigner.did, purpose, pairingDigest: newAccountAnchorSalt() };
    const intro = await createAgentIntroduction({ pairing, signer: holder, now: now(), lifetimeSeconds: 180 });
    let request: Request | undefined;
    const redeemed = await redeemAgentIntroduction({
      pairing, introduction: intro.introduction, ports: { accounts: ports.accounts, now },
      async reserve(reservation: { channelBinding: Hex }) {
        const body = suite.accountRequestBody({ agreement, definitionDigest, holder: holder.did, issuer, ...audience,
          purpose, retentionSeconds: 0, onwardSharing: false, channelBinding: reservation.channelBinding, now: now() });
        const signed = await suite.secureAccountBody('ApRequestV1', body, agreement.digest, workshopSigner);
        const result = await withLedger(guard => guard.openRequest(reservation, signed));
        if (result === 'reserved') request = signed;
        return result;
      },
    });
    if (redeemed.result !== 'valid' || !request || redeemed.channelBinding !== intro.channelBinding) throw Error('No verified introduction');
    const input = { request: encodeAccountObject(request), channelBinding: intro.channelBinding, agreement, ports: { accounts: ports.accounts, now } };
    const checked = await suite.verifyAccountRequest({ ...input, holder: holder.did });
    if (checked.result !== 'valid') throw Error('No verified workshop request');
    const release = accountReleaseFor(checked, [credential]);
    expect(release.verifier === workshopSigner.did && release.purpose === purpose && release.retentionSeconds === 0 &&
      release.onwardSharing === false && release.issuer === issuer && release.definitionDigest === definitionDigest).toBe(true);
    return { request, input, release };
  }

  // One explicit user choice for precisely this verifier, request, channel,
  // credential and retention policy. Declining or changing the request signs nothing.
  type Challenge = Awaited<ReturnType<typeof challenge>>;
  let approved: Hex | undefined, signatures = 0;
  const present = (q: Challenge) => suite.presentWithRelease({
    ...q.input, credentials: [credential],
    signer: { did: holder.did, custodyEpoch: holder.custodyEpoch, signTypedData(data: Parameters<AccountSigner['signTypedData']>[0]) {
      signatures++;
      return holder.signTypedData(data);
    } },
    releases: { async take(r: { releaseDigest: Hex; expires: number }) {
      if (!approved || r.releaseDigest !== approved || r.expires <= now()) return false;
      approved = undefined;
      return true;
    } },
  });

  // The verifier supplies its own stored request and its own current view of
  // issuer recognition and credential status. Only a valid proof consumes the nonce.
  async function verify(q: Challenge, presentation: string, failure?: 'trust' | 'standing') {
    const evidence = await i.portsForOpening(i.delivery.opening, 'workshop');
    const readers = { ...evidence.ports };
    if (failure === 'trust') readers.issuerTrust = async () => ({ kind: 'untrusted', reason: 'withdrawn' });
    if (failure === 'standing') readers.status = async () => ({ kind: 'unread', reason: 'offline' });
    return withLedger(guard => suite.verifyAccountPresentation({
      presentation, request: q.request, agreement, channelBinding: q.input.channelBinding, ...audience,
      anchorSalts: [evidence.anchorSalt], ports: { ...readers, consumeChallenge: guard.consumeChallenge },
    }));
  }

  try {
    const began = performance.now();
    const first = await challenge();
    const requestMs = performance.now() - began;
    const fresh = await challenge();
    expect(first.request.nonce !== fresh.request.nonce).toBe(true);
    expect((await present(first)).reason).toBe('release_required');
    approved = accountReleaseDigest({ ...first.release, onwardSharing: true });
    expect((await present(first)).reason).toBe('release_required');
    approved = accountReleaseDigest(first.release);
    expect((await present(fresh)).reason).toBe('release_required');
    expect(signatures).toBe(0);

    const consented = performance.now();
    const reply = await present(first);
    const presentMs = performance.now() - consented;
    expect(reply.result).toBe('valid');
    expect((await present(first)).reason).toBe('release_required');
    expect(signatures).toBe(1);
    const vp = JSON.parse(reply.presentation);
    expect(vp.verifiableCredential.length === 1 && encodeAccountObject(vp.verifiableCredential[0]) === i.delivery.credential).toBe(true);
    expect(await verify(fresh, reply.presentation)).toMatchObject({ result: 'invalid', reason: 'nonce_mismatch' });
    expect(await verify(first, reply.presentation, 'trust')).toMatchObject({ result: 'invalid', reason: 'issuer_not_trusted' });
    expect(await verify(first, reply.presentation, 'standing')).toMatchObject({ result: 'indeterminate' });

    const arrived = performance.now();
    const result = await verify(first, reply.presentation);
    const verified = performance.now();
    expect(result).toMatchObject({ result: 'valid', credentials: [{ result: 'valid', securedDigest: accountDigest(credential) }] });
    const replayAt = performance.now();
    const replay = await verify(first, reply.presentation);
    const replayMs = performance.now() - replayAt;
    expect(replay).toMatchObject({ result: 'invalid', reason: 'challenge_not_outstanding' });
    approved = accountReleaseDigest(fresh.release);
    const renewed = await present(fresh);
    expect(renewed.result).toBe('valid');
    expect(await verify(fresh, renewed.presentation)).toMatchObject({ result: 'valid' });
    expect(signatures).toBe(2);
    return { requestMs, presentMs, verifyMs: verified - arrived, replayMs };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
