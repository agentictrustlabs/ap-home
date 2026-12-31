// ACCOUNT-ONLY EMAIL VERIFIED, the operator's steps around the issuer account's approval S2 (docs/runbooks/account-only-email.md).
//
//   preflight   READ ONLY. Makes S2 once (kept in --dir), reads the chain, prints exactly what would be approved and
//               checks it against the estate's generated Worker configurations. It has no key and sends nothing.
//   settings    READ ONLY. Writes ACCOUNT_EMAIL and two new caller tokens into --dir (0600). Prints none of them.
//   approve     ONE operation: the issuer account calls itself, approveDigest(S2). Without `--send <digest>` it only reads.
//   revoke      ONE operation: revokeDigest(S2). Ends S2 at once, and leaves S. Without `--send <digest>` it only reads.
//
//   pnpm exec tsx scripts/account-email.mts preflight --estate <id> --town <town folder> --registry 0x… --custodian 0x… --dir <private folder>
//
// `--town` holds deployments.json and rpc-token, as AP Studio keeps them; `--rpc` is the chain's reader. `approve` and
// `revoke` with `--send` also need the town operator's sign-in to the key service, supplied as AKCS_RUNTIME_TOKEN.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createPublicClient, http, type Address, type Hex } from 'viem';
import { hashDelegation, type Delegation } from '@agenticprimitives/delegation';
import { settingsFor } from '../apps/agent-runtime/src/account-email/workers.ts';
import { authorityConfig } from '../apps/agent-runtime/src/evidence/authority.ts';
import { estateSignerConfig } from '../apps/agent-runtime/src/evidence/estate-signer.ts';
import { parseIssuanceStanding } from '../apps/agent-runtime/src/evidence/issuance-standing.ts';
import { parseIssuanceRecord } from './estate-oneclick/estate-issuance-steps.mts';
import { readWorkerSettings } from './lib/estate-rules.mts';
import { wranglerVars } from './estate-shape.mts';
import { planOf, readGround, settingsText, type AccountEmailFacts, type AccountEmailPlan } from './lib/account-email-plan.mts';
import { CHAIN_POLL_MS } from './lib/chain-poll.mts';

const [command, ...rest] = process.argv.slice(2);
const flag = (name: string): string | undefined => { const i = rest.indexOf('--' + name); return i < 0 ? undefined : rest[i + 1]; };
const want = (name: string): string => { const v = flag(name); if (!v) throw new Error(`--${name} is needed`); return v; };
const say = (line = '') => console.log(line);
const iso = (s: number) => new Date(s * 1000).toISOString();
const address = (v: string, what: string): Address => { if (!/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`${what} is not an address`); return v.toLowerCase() as Address; };

async function main() {
  if (!['preflight', 'settings', 'approve', 'revoke'].includes(command ?? '')) throw new Error('preflight, settings, approve or revoke');
  const estate = want('estate'), dir = resolve(want('dir')), root = resolve(import.meta.dirname, '..'), inside = relative(root, dir);
  if (!inside || (!inside.startsWith('..') && !isAbsolute(inside))) throw new Error('--dir must be outside the repository');
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  // The estate's public facts, from its own generated files.
  const text = (p: string) => readFileSync(join(root, p), 'utf8');
  const record = parseIssuanceRecord(text(`estates/${estate}.issuance.json`), estate), rv = wranglerVars(join(root, 'apps/agent-runtime/wrangler.toml'), estate);
  const varOf = (file: string, name: string) => { const m = new RegExp(`^${name} = '(.*)'$`, 'm').exec(readWorkerSettings(join(root, `apps/agent-runtime/wrangler.${estate}-issuance-${file}.toml`))); if (!m) throw new Error(`the ${file} configuration has no ${name}`); return m[1]!; };
  const signer = estateSignerConfig(varOf('signer', 'SIGNER_CONFIG')), { issue } = signer;
  const authority = authorityConfig.parse(JSON.parse(varOf('authority', 'AUTHORITY_CONFIG'))), approver = authorityConfig.parse(JSON.parse(varOf('approver', 'AUTHORITY_CONFIG')));
  if (!issue.mailbox) throw new Error('the signer has no mailbox pins');
  const facts: AccountEmailFacts = { record, homeOrigin: signer.publication.pins.homeOrigin, chainId: issue.chainId, actor: issue.actor as Address, audience: issue.evidence.audience, approvedHashRegistry: address(rv.APPROVED_HASH_REGISTRY ?? '', 'APPROVED_HASH_REGISTRY') };

  // S2 is made once: its salt is random, so another run would be another digest.
  const planFile = join(dir, `${estate}.s2.json`), now = Math.floor(Date.now() / 1000);
  let plan: AccountEmailPlan;
  if (existsSync(planFile)) plan = JSON.parse(readFileSync(planFile, 'utf8')) as AccountEmailPlan;
  else if (command !== 'preflight') throw new Error('there is no S2 here: run preflight first');
  else { plan = planOf(facts); writeFileSync(planFile, JSON.stringify(plan, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); }
  const wire = parseIssuanceStanding(plan.standing), s2 = { ...wire.wire, salt: BigInt(String(wire.wire.salt)) } as unknown as Delegation;
  if (hashDelegation(s2, wire.chainId, wire.delegationManager) !== plan.standingHash) throw new Error('the kept S2 is not the one its digest names');

  const custodian = address(want('custodian'), '--custodian'), registry = address(want('registry'), '--registry');
  const town = want('town'), rpc = want('rpc'), token = readFileSync(join(town, 'rpc-token'), 'utf8').trim(), sHash = record.standing!.standingHash as Hex;
  const client = createPublicClient({ pollingInterval: CHAIN_POLL_MS, cacheTime: 0, transport: http(rpc, { retryCount: 0, fetchOptions: { redirect: 'error', headers: { authorization: 'Bearer ' + token } } }) });
  const readNow = () => readGround(client as never, { issuer: plan.issuer, custodian, registry, approvedHashRegistry: facts.approvedHashRegistry, delegationManager: wire.delegationManager as Address, hashes: [sHash, plan.standingHash] });
  const ground = await readNow(), [s, two] = ground.standing as [typeof ground.standing[0], typeof ground.standing[0]];

  // The parser every Worker uses, over stand-in callers and one stand-in resident, and each Worker's own configuration.
  const probe = settingsText(facts, plan, ground, { custodian, residents: ['0x' + '01'.repeat(20)], until: plan.validUntil, signerSha256: 'a'.repeat(64), statusSha256: 'b'.repeat(64) });
  for (const c of [authority, approver, { chainId: issue.chainId, enforcers: issue.enforcers, audience: issue.evidence.audience }]) settingsFor({ ACCOUNT_EMAIL: probe.text }, c as never);
  const checks: [string, boolean][] = [
    ['the chain is the estate\'s', ground.chainId === facts.chainId], ['the custodian is the issuer account\'s only custodian', ground.isCustodian && ground.custodians === 1],
    ['the issuer and the actor are the signer\'s', issue.subject === plan.issuer && issue.estate === estate], ['the authority knows the actor as its issuer caller', authority.callers.some((c) => c.role === 'issuer' && c.actor === facts.actor)],
    ['S is still approved, and is not S2', s.approved && !s.revoked && sHash !== plan.standingHash], ['S2 has not ended', now < plan.validUntil], ['S2 is not revoked', !two.revoked],
  ];
  say(`block ${ground.block} of chain ${ground.chainId}, ${iso(ground.at)}`);
  say(`S   ${sHash}: ${s.approved ? 'approved' : 'NOT approved'}`);
  say(`S2  ${plan.standingHash}: ${two.approved ? 'approved' : 'not approved'}, from ${iso(plan.validAfter)} until ${iso(plan.validUntil)}`);

  if (command === 'preflight') {
    say(); say('What S2 allows, read from its own caveats:');
    const p = probe.settings;
    for (const [k, v] of [['issuer (delegator)', p.issuer], ['approver key A (delegate)', p.approver], ['issuer custodian', custodian], ['custody epoch', p.custodyEpoch], ['actor', p.actor], ['definition', p.definitionDigest], ['policy', p.policyDigest],
      ['key id', p.issuerKeyId], ['audience', p.audience], ['rule', 'mailbox-challenge-v1'], ['agreement', p.agreement.digest], ['approved accounts', JSON.stringify(ground.chain.approvedAccounts)], ['standing registry', JSON.stringify(ground.chain.registry)]]) say(`  ${String(k).padEnd(27)} ${v}`);
    say('  S2 cannot name residents: the approver, the authority, the signer and the runtime each enforce the list.');
    say(); say('The one call `approve --send` makes, from the issuer account to itself, sponsored:'); say(`  to ${plan.approve.to}  value 0  data ${plan.approve.data}`);
    say('The call that ends S2 early (`revoke --send`):'); say(`  to ${plan.revoke.to}  value 0  data ${plan.revoke.data}`);
    say();
  }
  for (const [what, ok] of checks) say(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (command === 'preflight') say('nothing was signed or sent');
  const failed = checks.some(([, ok]) => !ok);
  // Revoking must stay possible when something else is wrong.
  if (failed && command !== 'revoke') { process.exitCode = 1; return; }
  if (command === 'preflight') return;

  if (command === 'settings') {
    const residents = readFileSync(want('residents-file'), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean), sha = (t: string) => createHash('sha256').update(t).digest('hex');
    const key = randomBytes(36).toString('base64url'), status = randomBytes(36).toString('base64url');
    const made = settingsText(facts, plan, ground, { custodian, residents, until: Math.min(plan.validUntil, now + Number(flag('days') ?? 7) * 86_400), signerSha256: sha(key), statusSha256: sha(status) });
    for (const [name, value] of [['ACCOUNT_EMAIL', made.text], ['ACCOUNT_EMAIL_KEY_TOKEN', key], ['ACCOUNT_EMAIL_STATUS_TOKEN', status]]) writeFileSync(join(dir, name!), value!, { mode: 0o600, flag: 'wx' });
    say(`written to ${dir}: ACCOUNT_EMAIL (${made.settings.residents.digests.length} resident(s), until ${iso(made.settings.residents.until)}), ACCOUNT_EMAIL_KEY_TOKEN, ACCOUNT_EMAIL_STATUS_TOKEN`);
    return;
  }

  const call = plan[command as 'approve' | 'revoke'], done = () => (command === 'approve') === two.approved;
  if (done()) { say(`nothing to send: S2 is ${two.approved ? 'approved' : 'not approved'} already`); return; }
  if (flag('send') === undefined) { say(`would send ONE operation: ${plan.issuer} calls itself, data ${call.data}. Add --send ${plan.standingHash}`); return; }
  if (flag('send') !== plan.standingHash) throw new Error('--send names another digest than the kept S2');
  const akcs = process.env.AKCS_RUNTIME_TOKEN;
  if (!akcs) throw new Error('AKCS_RUNTIME_TOKEN is needed to send');
  const [{ estateVaultAccounts }, { userOpSender }, { AgentAccountClient }] = await Promise.all([import('./lib/vault-accounts.mts'), import('./lib/agent-userop.mts'), import('@agenticprimitives/agent-account')]);
  const accounts = await estateVaultAccounts(rv, akcs), d = JSON.parse(readFileSync(join(town, 'deployments.json'), 'utf8')) as Record<string, Address>, rpcUrl = want('send-rpc');
  if (accounts.custodian.address.toLowerCase() !== custodian) throw new Error('the key service answers for another custodian');
  const common = { rpcUrl, chainId: facts.chainId, entryPoint: d.entryPoint! };
  const send = userOpSender({ client: new AgentAccountClient({ pollingIntervalMs: CHAIN_POLL_MS, ...common, factory: d.agentAccountFactory! }), ...common, paymaster: d.smartAgentPaymaster!, ...accounts, log: say });
  await send(plan.issuer, { to: call.to, value: 0n, data: call.data }, `${command} S2`);
  const after = (await readNow()).standing;
  if (after[1]!.approved !== (command === 'approve')) throw new Error('it was sent, and the chain does not show it');
  say(`S2 is ${after[1]!.approved ? 'approved' : 'no longer approved'}; S is ${after[0]!.approved ? 'still approved' : 'NOT approved'}`);
}
main().catch((e) => { console.error(e instanceof Error ? e.message.split('\n')[0]! : 'failed'); process.exitCode = 1; });
