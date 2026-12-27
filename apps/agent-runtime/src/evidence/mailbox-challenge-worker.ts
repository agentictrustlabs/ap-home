// Spec 465 §6.3 rule 2 (H4). The mailbox challenge as a private Worker.
//
// Reached only by service binding (`MAILBOX_CHALLENGE` on the Home; the issuance side binds it for the two
// receipt questions). It has no route and no public hostname, and `fetch` answers 404. It holds the mail binding,
// the commitment key and the receipt signer. The Home holds none of them.
//
// Rate limits stay with the caller (the Home's signin-limits): this Worker is not reachable by a browser.
import { WorkerEntrypoint } from 'cloudflare:workers';
import {
  parseMailboxReceiptKey, verifyMailboxReceipt,
  type MailboxChallengeService, type MailboxReceiptUse,
} from '@ap-home/shared/mailbox-receipt';
import { mailboxAddressMatches, type MailboxBindResult, type MailboxCheckResult, type MailboxStartResult } from './mailbox-challenge.js';
import {
  durableMailboxReceiptLedger, mailboxCommitmentKey, mailboxObjectName, type MailboxChallengeEnv,
} from './mailbox-challenge-do.js';

export { MailboxChallengeDO, MailboxReceiptLedgerDO } from './mailbox-challenge-do.js';

export type { MailboxChallengeService, MailboxReceiptUse } from '@ap-home/shared/mailbox-receipt';

export default class MailboxChallengeEntrypoint extends WorkerEntrypoint<MailboxChallengeEnv> implements MailboxChallengeService {
  async #object(address: string) {
    const name = await mailboxObjectName(this.env, address);
    return name ? this.env.MAILBOX_CHALLENGES.get(this.env.MAILBOX_CHALLENGES.idFromName(name)) : null;
  }

  async start(input: { address: string; audience: string }): Promise<MailboxStartResult> {
    const object = await this.#object(input?.address);
    return object ? object.start(input) : { ok: false, reason: 'invalid_address' };
  }

  async check(input: { address: string; code: string; agent: string | null; audience: string }): Promise<MailboxCheckResult> {
    const object = await this.#object(input?.address);
    return object ? object.check(input) : { ok: false, reason: 'invalid_address' };
  }

  async bind(input: { address: string; confirmation: string; agent: string; audience: string }): Promise<MailboxBindResult> {
    const object = await this.#object(input?.address);
    return object ? object.bind(input) : { ok: false, reason: 'invalid_address' };
  }

  async useReceipt(input: { receipt: string; agent: string; address: string; scope: string }): Promise<MailboxReceiptUse> {
    const env = this.env;
    const key = parseMailboxReceiptKey(env.MAILBOX_RECEIPT_JWK);
    if (!key || typeof input?.agent !== 'string') return { ok: false, reason: 'unavailable' };
    const verdict = await verifyMailboxReceipt(input.receipt, {
      key, estate: env.MAILBOX_ESTATE, origin: env.MAILBOX_ORIGIN, audience: env.MAILBOX_AUDIENCE,
      agent: input.agent, now: Math.floor(Date.now() / 1000),
    });
    if (!verdict.ok) return verdict;
    // Only this side holds the commitment key, so only it can say whether the receipt is for this address.
    if (!(await mailboxAddressMatches(mailboxCommitmentKey(env), verdict.receipt, input.address))) return { ok: false, reason: 'address' };
    const { jti, exp } = verdict.receipt;
    if (!(await durableMailboxReceiptLedger(env).consume({ scope: input.scope, jti, exp }))) return { ok: false, reason: 'spent' };
    return { ok: true, receipt: verdict.receipt };
  }

  override async fetch(): Promise<Response> { return new Response(null, { status: 404 }); }
}
