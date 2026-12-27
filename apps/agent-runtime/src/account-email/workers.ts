// THE THREE PRIVATE ROUTES, one per issuance Worker, and the ports each gives its layer (approval.ts).
//
//   approver    POST https://estate-approver.internal/v1/account-email/grant        the authority's approver token
//   authority   POST https://credential-evidence.internal/v1/account-email/issue    the runtime's issuer caller token
//   signer      POST https://estate-signer.internal/v1/account-email/sign           the authority's signer token
//
// They stand beside the web-issued credentials' routes, over the same private bindings and caller tokens, and use the
// SAME ledger objects: a mailbox code spent for one credential opens no other, of either kind. With `ACCOUNT_EMAIL`
// unset, malformed or ended, each answers the one 403.
import type { Address, Hex } from 'viem';
import { mailboxEvidencePorts, type MailboxReceiptPinEnv } from '../estate-mailbox-receipt.js';
import { authorityConfig, type AuthorityConfig } from '../evidence/authority.js';
import { liveChecksOver } from '../evidence/chain.js';
import { ESTATE_AUTHORITY_ORIGIN } from '../evidence/client.js';
import { ledgerPorts, type LedgerObject } from '../evidence/object-ledger.js';
import { chainJudgement, operatorBatch, operatorChain, type OperatorChainEnv } from '../evidence/operator-chain.js';
import type { EstateSignerConfig, SignerLedger } from '../evidence/estate-signer.js';
import { ESTATE_SIGNER_ORIGIN } from '../issuer-publication-stations.js';
import { privateCredentialJson } from '../private-credential-service.js';
import { createMailboxReceiptVerifier } from '../estate-mailbox-receipt.js';
import { parseMailboxReceiptKey } from '@ap-home/shared/mailbox-receipt';
import { ESTATE_CREDENTIAL_TYPE_NAMES } from '@ap-home/shared/estate-credential-types';
import { approveAccountEmail, authorizeAccountEmail, releaseAccountEmail, standingStands } from './approval.js';
import { parseAccountEmailSettings, type AccountEmailSettings } from './settings.js';

export interface AccountEmailEnv { /** This Worker's own copy of the installation (settings.ts). Unset: off. */ ACCOUNT_EMAIL?: string }
const APPROVER_ORIGIN = 'https://estate-approver.internal';
export const ACCOUNT_EMAIL_URLS = Object.freeze({
  grant: APPROVER_ORIGIN + '/v1/account-email/grant', issue: ESTATE_AUTHORITY_ORIGIN + '/v1/account-email/issue', sign: ESTATE_SIGNER_ORIGIN + '/v1/account-email/sign',
});
type Caller = { tokenHash: string; validFrom: number; expiresAt: number };
const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };
const seconds = () => Math.floor(Date.now() / 1000);

async function known(token: string, callers: readonly Caller[], now: number): Promise<boolean> {
  const seen = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return callers.filter((c) => {
    const pin = c.tokenHash.replace(/^0x/, '');
    let d = pin.length ^ seen.length;
    for (let i = 0; i < seen.length; i++) d |= seen.charCodeAt(i) ^ (pin.charCodeAt(i) || 0);
    return d === 0 && c.validFrom <= now && now < c.expiresAt;
  }).length === 1;
}

/** One private request: exact URL, POST, one known token, no browser headers. Every refusal is the same 403. */
export async function accountEmailRequest(request: Request, i: { url: string; header: 'authorization' | 'x-ap-authorization'; callers(): readonly Caller[]; now?: number; run(body: unknown): Promise<unknown> }): Promise<Response> {
  try {
    const token = /^Bearer ([\w-]{43,256})$/.exec(request.headers.get(i.header) ?? '')?.[1];
    if (request.method !== 'POST' || request.url !== i.url || !token || ['cookie', 'origin', 'sec-fetch-site'].some((h) => request.headers.has(h)) ||
        !await known(token, i.callers(), i.now ?? seconds())) throw Error('caller_refused');
    return Response.json(await i.run(await privateCredentialJson(request, 32_768)), { headers });
  } catch (e) {
    // A fixed word for the operator's log. No resident, document, code, digest, token or upstream text.
    console.warn(JSON.stringify({ kind: 'account_email_refused', at: new URL(i.url).pathname, ...(e instanceof Error && /^[a-z][a-z0-9_]{0,63}$/.test(e.message) ? { error: e.message } : {}) }));
    return Response.json({ error: 'account_email_refused' }, { status: 403, headers });
  }
}
async function ask(to: { fetch(r: Request): Promise<Response> }, url: string, header: string, token: string, body: unknown): Promise<unknown> {
  const answer = await to.fetch(new Request(url, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20_000), headers: { [header]: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  if (answer.status !== 200) throw Error('account_email_layer_refused');
  return privateCredentialJson(answer, 32_768);
}
const lower = (o: object) => JSON.stringify(Object.entries(o).filter(([k]) => k !== 'delegationManager').map(([k, v]) => [k, String(v).toLowerCase()]).sort());
/** The Worker's own settings and its existing configuration must describe one estate, chain and set of contracts. */
export function settingsFor(env: AccountEmailEnv, c: Pick<AuthorityConfig, 'chainId' | 'enforcers' | 'audience'>): AccountEmailSettings {
  const s = parseAccountEmailSettings(env.ACCOUNT_EMAIL);
  if (s.chainId !== c.chainId || s.audience !== c.audience || s.delegationManager !== c.enforcers.delegationManager.toLowerCase() || lower(s.enforcers) !== lower(c.enforcers)) throw Error('account_email_not_configured');
  return s;
}

// ── the approver ─────────────────────────────────────────────────────────────────────────────────────────────────
export interface ApproverWiring extends AccountEmailEnv, MailboxReceiptPinEnv { AUTHORITY_CONFIG: string; APPROVER_CALLER: string }
export function accountEmailGrant(request: Request, env: ApproverWiring, w: {
  state(): LedgerObject; signer(): (digest: Hex) => Promise<Hex>; now?(): number;
  accredited(q: { issuer: string; typeId: string; definitionDigest: Hex; now: number }): Promise<boolean>;
}): Promise<Response> {
  const now = w.now ?? seconds;
  return accountEmailRequest(request, { url: ACCOUNT_EMAIL_URLS.grant, header: 'authorization', now: now(), callers: () => [JSON.parse(env.APPROVER_CALLER) as Caller], async run(order) {
    const s = settingsFor(env, authorityConfig.parse(JSON.parse(env.AUTHORITY_CONFIG)));
    const state = w.state();
    return approveAccountEmail(s, order, {
      now, mailbox: mailboxEvidencePorts(env, ledgerPorts(state).receipts), sign: (digest) => w.signer()(digest),
      kept: (key) => state.kept(key), keep: (key, value, until) => state.keep(key, value, until),
      accredited: () => w.accredited({ issuer: 'eip155:' + s.chainId + ':' + s.issuer, typeId: ESTATE_CREDENTIAL_TYPE_NAMES.email.typeId, definitionDigest: s.definitionDigest, now: now() }),
    });
  } });
}

// ── the authority ────────────────────────────────────────────────────────────────────────────────────────────────
export interface AuthorityWiring extends AccountEmailEnv, MailboxReceiptPinEnv, OperatorChainEnv {
  AUTHORITY_CONFIG: string; UNIVERSAL_SIGNATURE_VALIDATOR: string; APPROVER_TOKEN: string; BROKER_CALLER: string;
  ESTATE_APPROVER: { fetch(request: Request): Promise<Response> }; ESTATE_SIGNER?: { fetch(request: Request): Promise<Response> };
}
export function accountEmailIssue(request: Request, env: AuthorityWiring, w: { state(): LedgerObject; now?(): number; chain?: Parameters<typeof chainJudgement>[0] }): Promise<Response> {
  const now = w.now ?? seconds;
  let config: AuthorityConfig;
  return accountEmailRequest(request, { url: ACCOUNT_EMAIL_URLS.issue, header: 'authorization', now: now(),
    callers: () => (config = authorityConfig.parse(JSON.parse(env.AUTHORITY_CONFIG))).callers.filter((c) => c.role === 'issuer'),
    async run(order) {
      const s = settingsFor(env, config);
      if (!env.ESTATE_SIGNER || !config.callers.some((c) => c.role === 'issuer' && c.actor === s.actor)) throw Error('account_email_not_configured');
      const ledger = ledgerPorts(w.state());
      const chain = w.chain ?? (() => ({ port: operatorChain(env, s.chainId), batch: operatorBatch(env) }));
      return authorizeAccountEmail(s, order, {
        now, mailbox: mailboxEvidencePorts(env, ledger.receipts), uses: ledger.uses, consume: ledger.consume, attempt: () => crypto.randomUUID(),
        grant: async (o) => await ask(env.ESTATE_APPROVER, ACCOUNT_EMAIL_URLS.grant, 'authorization', env.APPROVER_TOKEN.trim(), o) as { wire: unknown; standing: unknown },
        judgement() {
          const head = chainJudgement(chain);
          return {
            settled: head.settled,
            checks: async () => liveChecksOver(config, env.UNIVERSAL_SIGNATURE_VALIDATOR as Address, 'issuer', await head.client()),
            // The same head as the delegation checks; its exit comparison is `settled`.
            async stands() {
              const c = await head.client();
              return standingStands(s, { getChainId: async () => c.chainId, getBlock: async () => c.block, readContract: ({ blockNumber: _at, ...call }) => c.readContract(call) });
            },
          };
        },
        sign: async (cmd) => {
          const { signature } = await ask(env.ESTATE_SIGNER!, ACCOUNT_EMAIL_URLS.sign, 'x-ap-authorization', env.BROKER_CALLER, cmd) as { signature?: unknown };
          if (typeof signature !== 'string' || !/^0x[0-9a-f]{130}$/.test(signature)) throw Error('account_email_signature_refused');
          return signature as Hex;
        },
      });
    } });
}

// ── the signer ───────────────────────────────────────────────────────────────────────────────────────────────────
export interface AccountEmailKeyBinding { sign(cmd: unknown, token: string): Promise<Hex> }
export interface SignerWiring extends AccountEmailEnv, OperatorChainEnv {
  /** The runtime's private entrypoint `AccountEmailKeyHolder` (account-email/key-worker.ts), and this Worker's token for it (secret). */
  ACCOUNT_EMAIL_KEY?: AccountEmailKeyBinding;
  ACCOUNT_EMAIL_KEY_TOKEN?: string;
}
export function accountEmailSign(request: Request, env: SignerWiring, w: { config(): EstateSignerConfig; ledger(): SignerLedger; now?(): number; stands?(s: AccountEmailSettings): Promise<boolean> }): Promise<Response> {
  const now = w.now ?? seconds;
  return accountEmailRequest(request, { url: ACCOUNT_EMAIL_URLS.sign, header: 'x-ap-authorization', now: now(), callers: () => [w.config().callers.issue], async run(cmd) {
    const { issue } = w.config(), ledger = w.ledger();
    const s = settingsFor(env, { chainId: issue.chainId, enforcers: issue.enforcers, audience: issue.evidence.audience });
    const key = env.ACCOUNT_EMAIL_KEY, token = env.ACCOUNT_EMAIL_KEY_TOKEN?.trim(), jwk = issue.mailbox && parseMailboxReceiptKey(JSON.stringify(issue.mailbox.publicKeyJwk));
    if (issue.subject !== s.issuer || issue.actor !== s.actor || issue.estate !== s.estate || !key || !token || !jwk) throw Error('account_email_not_configured');
    const audience = issue.mailbox!.audience;
    return releaseAccountEmail(s, cmd, {
      now, consume: ledger.consume,
      stands: () => w.stands ? w.stands(s) : standingStands(s, operatorChain(env, s.chainId)),
      mailbox: { origin: s.homeOrigin, audience, receipts: { claim: async (jti, operation) => ledger.bind('estate-receipt:' + jti, operation) },
        verifyMailboxReceipt: createMailboxReceiptVerifier({ key: jwk, estate: s.estate, origin: s.homeOrigin, audience }) },
      // Invoked on the bound service so Cloudflare RPC keeps its receiver.
      key: (c) => key.sign(c, token),
    });
  } });
}
