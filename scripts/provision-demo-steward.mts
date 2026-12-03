/**
 * PROVISION A DEVELOPMENT ESTATE'S DEMO STEWARD (aims-w2 H12 × owner rule 2026-12-02: "live sites are dev estates; no
 * security fix may cost a demo persona a flow there"). NOT RUN BY THE BRANCH THAT ADDED IT — an operator runs it, per
 * development estate, after the runtime that reads `DEMO_APPROVAL_STEWARD` is deployed.
 *
 * Why: spec 448 §0 counts a person's OWN approval of her own high-risk act only from an account whose custody holds a
 * passkey. A demo persona's custodian is an EOA key in the Home's DEMO_PERSONA_KEYS, so "add a passkey", "send this
 * email as me" and every other high-risk act whose party is herself would be refused for ever. The own-voice rule is not
 * weakened. Instead a DISTINCT demo persona — the steward — is asked, and its approval counts the way every steward's
 * does: a signature over the loop's binding by an account holding a stewardship grant FROM HER that verifies on chain.
 *
 * What it does (no chain transaction; the grants are signatures her account validates by ERC-1271):
 *   1. refuses unless the estate is declared `development` (`check:estate-shape` refuses the setting on production);
 *   2. signs in as the steward persona (`--steward`, default `steward`, which must already be one of the Home's demo
 *      people — `scripts/estate-oneclick/demo-people.mts` makes demo people; this script makes none);
 *   3. for each resident persona (the declaration's `residents`, the steward excepted): signs in as her, mints the
 *      Home's oversight-shaped STEWARDSHIP wire her → steward (timestamp + value 0 + governance allowedTargets — the
 *      shape `chainStewardshipCheck` recognises), signs it with HER key through persona-sign, and records it as the
 *      steward's link to her (`POST /connect/related-orgs` under the STEWARD's session → the steward's
 *      `relationships.data`, where `stewardshipOver` finds it and re-verifies it on chain on every use);
 *   4. writes `runtimeSettings.DEMO_APPROVAL_STEWARD = <steward SA>` into the declaration and the derived var into the
 *      runtime's `[env.<id>.vars]` (deploy the runtime after).
 *
 *   npx tsx scripts/provision-demo-steward.mts --estate faithnet [--steward steward] [--days 3650] [--write]
 *
 * Without `--write` it signs in, prints what it would mint and record, and changes nothing.
 * UNVERIFIED until first run: that `/connect/related-orgs` accepts a person-kind steward link (kind "person",
 * relationship "steward"); the smoke script (`scripts/smoke-demo-steward.mts`) proves the whole path after.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toHex, type Address, type Hex } from 'viem';
import { getDeployments } from '@agenticprimitives/contracts/deployments';
import { buildCaveat, encodeAllowedTargetsTerms, encodeTimestampTerms, encodeValueTerms, hashDelegation, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';
import { ESTATES_DIR, deriveVars, runtimeSettingFindings, setWranglerVar, type EstateDeclaration } from './estate-shape.mts';

const arg = (k: string): string | undefined => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const fail = (m: string): never => { console.error(`\n✗ ${m}`); process.exit(1); };
const ESTATE = arg('estate') ?? fail('--estate <id> is required');
const STEWARD = arg('steward') ?? 'steward';
const DAYS = Number(arg('days') ?? 3650);
const WRITE = process.argv.includes('--write');

const declFile = join(ESTATES_DIR, `${ESTATE}.estate.json`);
const decl = JSON.parse(readFileSync(declFile, 'utf8')) as EstateDeclaration & { deployment?: string };
if (decl.stage !== 'development') fail(`${ESTATE} is declared ${JSON.stringify(decl.stage ?? null)} — a demo steward is provisioned on a development estate only`);
const HOME = `https://${decl.homeHost}`;
const D = getDeployments((decl.deployment ?? decl.town) as never) as unknown as Record<string, string> & { chainId: number };
const CHAIN = Number(D.chainId);
const DM = D.delegationManager as Address;
// The Home's oversight targets (apps/home/src/lib/chain.ts OVERSIGHT_CONTRACTS); absent means absent, never zero.
const targets = [D.agentRelationship, D.agentNameRegistry, D.permissionlessSubregistry].filter((a): a is string => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a) && !/^0x0{40}$/i.test(a)) as Address[];

const j = async (r: Response) => { const t = await r.text(); try { return JSON.parse(t); } catch { return { _raw: t.slice(0, 250), _status: r.status }; } };
async function signIn(handle: string): Promise<{ session: string; sa: Address }> {
  const si = await j(await fetch(`${HOME}/connect/demo-signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle, client_id: 'demo-web' }) }));
  const sa = String(si.agent ?? '').toLowerCase();
  if (!si.homeSession || !/^0x[0-9a-f]{40}$/.test(sa)) fail(`${handle} is not a demo person of ${HOME}: ${JSON.stringify(si).slice(0, 200)}`);
  return { session: String(si.homeSession), sa: sa as Address };
}
async function personaSign(session: string, digest: Hex): Promise<Hex> {
  const b = await j(await fetch(`${HOME}/connect/persona-sign`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session}` }, body: JSON.stringify({ digest }) }));
  if (!b.signature) fail(`persona-sign refused: ${JSON.stringify(b).slice(0, 200)}`);
  return b.signature as Hex;
}

const steward = await signIn(STEWARD);
console.log(`${ESTATE} (${HOME}, eip155:${CHAIN}) — demo steward ${STEWARD} = ${steward.sa}${WRITE ? '' : '  [dry run: nothing is recorded]'}`);
const validUntil = Math.floor(Date.now() / 1000) + DAYS * 86_400;
for (const handle of (decl.residents ?? []).filter((h) => h !== STEWARD)) {
  const her = await signIn(handle);
  if (her.sa === steward.sa) fail(`${handle} and ${STEWARD} are the same account — a steward is a distinct persona`);
  const d: Delegation = {
    delegator: her.sa, delegate: steward.sa, authority: ROOT_AUTHORITY,
    caveats: [
      buildCaveat(D.timestampEnforcer as Address, encodeTimestampTerms(0, validUntil)),
      buildCaveat(D.valueEnforcer as Address, encodeValueTerms(0n)),
      buildCaveat(D.allowedTargetsEnforcer as Address, encodeAllowedTargetsTerms(targets)),
    ],
    salt: BigInt(toHex(crypto.getRandomValues(new Uint8Array(16)))), signature: '0x',
  };
  const digest = hashDelegation(d, CHAIN, DM);
  if (!WRITE) { console.log(`· ${handle} ${her.sa} → ${STEWARD}: would mint stewardship ${digest.slice(0, 18)}… and record it as ${STEWARD}'s link`); continue; }
  d.signature = await personaSign(her.session, digest); // HER key: her account validates it (ERC-1271), no transaction
  const r = await j(await fetch(`${HOME}/connect/related-orgs`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${steward.session}` }, body: JSON.stringify({
    person: steward.sa, orgAgent: her.sa, orgName: handle, purpose: 'demo-steward', requestedBy: 'provision-demo-steward',
    kind: 'person', parent: steward.sa, relationship: 'steward', stewardshipDelegation: { ...d, salt: d.salt.toString() },
  }) }));
  console.log(`${r.ok === true || r.link || r.orgAgent ? '✓' : '✗'} ${handle} ${her.sa} → ${STEWARD}: ${JSON.stringify(r).slice(0, 160)}`);
}

if (WRITE) {
  const next = { ...decl, runtimeSettings: { ...(decl.runtimeSettings ?? {}), DEMO_APPROVAL_STEWARD: steward.sa } } as EstateDeclaration;
  const findings = runtimeSettingFindings(next);
  if (findings.length) fail(`the declaration would not check green: ${JSON.stringify(findings)}`);
  writeFileSync(declFile, `${JSON.stringify(next, null, 2)}\n`);
  const toml = join('apps', 'agent-runtime', 'wrangler.toml');
  console.log(setWranglerVar(toml, ESTATE, 'DEMO_APPROVAL_STEWARD', deriveVars(next).DEMO_APPROVAL_STEWARD!));
  console.log(`\nDeclared. Deploy the runtime for ${ESTATE}, then run: npx tsx scripts/smoke-demo-steward.mts --estate ${ESTATE} --by <persona>`);
}
