// THE ISSUER'S OWN RECORD OF ONE ACCOUNT-ONLY EMAIL VERIFIED (apps/agent-runtime/src/account-email; docs/runbooks/
// account-only-email.md). In the issuer agent's vault, beside its web-issued issuances and never among them:
//
//   credential.publication:account-email:<operation>       the exact body, its salt, then the signed credential and what became of it
//   credential.publication:account-email:member:<member>   which operation is current for that person
//
// WHY IT IS KEPT. The body has random ids and status handles: a retry must reuse it, never build a second. The salt is
// what makes the chain's commitment checkable. And the handles are the only way to suspend or revoke. The credential is
// not on chain and nobody else has it for the issuer, so losing this record would leave a credential nobody can revoke.
//
// It decides nothing about approval: it opens a body only for a listed resident with the estate's own mailbox receipt,
// and it keeps a credential only when it is that body signed by the issuer's pinned custodian.
import { credentialDigestOf, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { accountCredentialBody, formatDidPkhEip155, newAccountAnchorSalt, type AccountCredentialBody } from '@agenticprimitives/verifiable-credentials/account';
import { accountEmailOperation, checkIssuedCredential, type AccountEmailCredential } from '../../agent-runtime/src/account-email/order.js';
import { ACCOUNT_EMAIL_CLAIMS, ACCOUNT_EMAIL_LIFETIME_SECONDS } from '../../agent-runtime/src/account-email/profile.js';
import { requireLive, requireResident, type AccountEmailSettings } from '../../agent-runtime/src/account-email/settings.js';
import type { EstateEvidencePorts } from '../../agent-runtime/src/estate-credential-types.js';
import { PUBLICATION_RECORD_PREFIX } from './credential-status-store.js';
import { VaultRevConflictError } from './db.js';
import { VAULT_RECORD_PREFIX, type DemoVault } from './vault.js';

export interface AccountEmailIssuance {
  type: 'AccountEmailIssuanceV1'; operation: Hex32; member: string; body: AccountCredentialBody; salt: Hex32;
  credential?: AccountEmailCredential; anchored?: true; revoked?: true;
}
const BASE = VAULT_RECORD_PREFIX + PUBLICATION_RECORD_PREFIX + 'account-email:';
const refuse = (word: string): never => { throw Error(word); };
const agent = (v: unknown): v is string => typeof v === 'string' && /^0x(?!0{40}$)[0-9a-f]{40}$/.test(v);
const hash = (v: unknown): v is Hex32 => typeof v === 'string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(v);

export const ACCOUNT_EMAIL_STEPS = ['open', 'signed', 'anchored', 'revoked', 'current'] as const;
export type AccountEmailStep = (typeof ACCOUNT_EMAIL_STEPS)[number];

export function createAccountEmailStore(o: {
  settings: AccountEmailSettings; vault: Pick<DemoVault, 'readStored' | 'writeGuarded'>; now(): number;
  mailbox: EstateEvidencePorts['mailbox'];
  /** The issuer vault's own single-use ledger, shared with the web-issued credentials: one code, one credential. */
  receipts: { claim(jti: string, operation: string, expiresAt: number): Promise<boolean> };
}) {
  const { settings: s, vault } = o;
  const owner = s.issuer;
  async function load(operation: Hex32): Promise<{ d: AccountEmailIssuance; rev: number } | null> {
    const row = await vault.readStored(owner, BASE + operation);
    if (!row) return null;
    const d = row.data as AccountEmailIssuance;
    if (row.deleted || d?.type !== 'AccountEmailIssuanceV1' || d.operation !== operation || !agent(d.member)) return refuse('account_email_record_invalid');
    return { d, rev: row.rev };
  }
  async function pointed(member: string) {
    const row = await vault.readStored(owner, BASE + 'member:' + member);
    if (!row) return { rev: -1, current: null };
    const current = row.deleted ? null : await load((row.data as { operation: Hex32 }).operation);
    if (!current || current.d.member !== member) return refuse('account_email_record_invalid');
    return { rev: row.rev, current };
  }
  const write = async (resource: string, data: unknown, rev: number) => {
    try { await vault.writeGuarded(owner, resource, data, { expectRev: rev }); }
    catch (e) { if (e instanceof VaultRevConflictError) refuse('account_email_changed'); throw e; }
  };
  async function step(operation: unknown, change: (d: AccountEmailIssuance) => Promise<AccountEmailIssuance> | AccountEmailIssuance): Promise<AccountEmailIssuance> {
    const held = hash(operation) ? await load(operation) : null;
    if (!held) return refuse('account_email_record_missing');
    const next = await change(held.d);
    if (next !== held.d) await write(BASE + held.d.operation, next, held.rev);
    return next;
  }

  return {
    /** The one issuance of this person's code. A repeat of the same code, or a credential still good, is the same record. */
    async open(i: { member: unknown; receipt: unknown }): Promise<AccountEmailIssuance> {
      const now = o.now();
      requireLive(s, now);
      if (!agent(i?.member) || typeof i.receipt !== 'string') return refuse('account_email_open_refused');
      const { member, receipt } = i as { member: string; receipt: string };
      requireResident(s, member);
      const seen = await o.mailbox?.verifyMailboxReceipt?.(receipt, { estate: s.estate, origin: s.homeOrigin, audience: o.mailbox.audience, agent: 'eip155:' + s.chainId + ':' + member, now });
      if (!seen || seen.ok !== true || o.mailbox?.origin !== s.homeOrigin) return refuse('account_email_mailbox_refused');
      const operation = accountEmailOperation(s, member, receipt), { rev, current } = await pointed(member);
      if (current) {
        const { d } = current, from = Date.parse(d.body.validFrom) / 1000;
        const good = !!d.credential && !d.revoked && now < Date.parse(d.body.validUntil) / 1000 && (d.anchored || now <= from + s.agreement.maxAnchorDelaySeconds);
        if (good || d.operation === operation) return d;
      }
      if (await o.receipts.claim(seen.jti, operation, seen.checkedAt + 300) !== true) return refuse('account_email_mailbox_refused');
      const d: AccountEmailIssuance = { type: 'AccountEmailIssuanceV1', operation, member, salt: newAccountAnchorSalt(), body: accountCredentialBody({
        agreement: s.agreement, definitionDigest: s.definitionDigest, issuer: s.issuerDid, subject: formatDidPkhEip155({ chainId: s.chainId, address: member as `0x${string}` }),
        claims: ACCOUNT_EMAIL_CLAIMS, validFrom: now, validUntil: now + ACCOUNT_EMAIL_LIFETIME_SECONDS }) };
      await write(BASE + operation, d, -1);
      await write(BASE + 'member:' + member, { operation }, rev);
      return d;
    },
    signed: (i: { operation: unknown; credential: unknown }) => step(i?.operation, async (d) => {
      if (d.credential) return d;   // the first signature is the one kept
      const { credential, member } = await checkIssuedCredential(s, i.credential);
      const { proof: _proof, ...body } = credential;
      if (member !== d.member || credentialDigestOf(body) !== credentialDigestOf(d.body)) return refuse('account_email_credential_refused');
      return { ...d, credential };
    }),
    anchored: (i: { operation: unknown }) => step(i?.operation, (d) => !d.credential ? refuse('account_email_not_signed') : d.anchored ? d : { ...d, anchored: true as const }),
    revoked: (i: { operation: unknown }) => step(i?.operation, (d) => !d.credential ? refuse('account_email_not_signed') : d.revoked ? d : { ...d, revoked: true as const }),
    async current(i: { member: unknown }): Promise<AccountEmailIssuance | null> { return agent(i?.member) ? (await pointed(i.member)).current?.d ?? null : refuse('account_email_open_refused'); },
  };
}
export type AccountEmailStore = ReturnType<typeof createAccountEmailStore>;
