// DEMO PEOPLE FOR AN ESTATE'S HOME — a few ready-made people to sign in as, so a new estate can be tried before
// Google or email sign-in is set up for it.
//
// Each demo person is a real Smart Agent on the chain whose custodian is a fresh key made here. The keys go straight
// into the Home's DEMO_PERSONA_KEYS secret (sensitive on Vercel: it cannot be read back) and nowhere else: never a
// file, never the log. The Home signs for them (apps/home/server/_lib/demo-custody.ts) and shows them under
// "Demo people" on its front door (NEXT_PUBLIC_ENABLE_DEMO_PEOPLE=true). Demo keys only: a real person's custody
// never lives in a Home secret.
//
// It also hides "Continue with Google" while the Home has no Google client (NEXT_PUBLIC_CREDENTIAL_METHODS=email):
// Google refuses a Home it does not know, so the button only led to an error page.
//
// Idempotent: a Home that already has DEMO_PERSONA_KEYS keeps its people (the secret cannot be read back, so
// making new ones would orphan the old). Called by the one-click build's Home step, and on its own for an estate
// built before demo people existed (.github/workflows/estate-demo-people.yml):
//
//   RPC_URL=<gateway url with a write token> FUNDER_PRIVATE_KEY=… VERCEL_TOKEN=… VERCEL_TEAM_ID=… \
//     npx tsx scripts/estate-oneclick/demo-people.mts --estate <id> [--project <id>-home] [--redeploy] [--repo org/repo] [--steward-only]
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Address, Hex } from 'viem';
import { AgentAccountClient } from '@agenticprimitives/agent-account';
import { deriveHomeEstateVars, deriveHomeVars, demoSettingFindings, type EstateDeclaration } from '../estate-shape.mts';
import { CHAIN_POLL_MS } from '../lib/chain-poll.mts';

export const DEMO_PEOPLE = [
  { handle: 'maya', name: 'Maya Chen', blurb: 'Demo person' },
  { handle: 'samuel', name: 'Samuel Okafor', blurb: 'Demo person' },
  { handle: 'grace', name: 'Grace Lee', blurb: 'Demo person' },
  { handle: 'daniel', name: 'Daniel Ruiz', blurb: 'Demo person' },
] as const;

/** aims-w2 H12 / review B1 — the estate's DEMO STEWARD: a distinct demo person the runtime asks to approve a passkey-less
 *  demo person's own high-risk act (her own voice cannot count without a passkey, spec 448 §0). It lives in its OWN
 *  secret (`DEMO_PERSONA_KEYS_STEWARD`, additive) so an existing Home — whose roster secret cannot be read back — gets one
 *  without re-typing anybody. Becomes their steward only through grants from each of them that verify on chain
 *  (scripts/provision-demo-steward.mts). */
export const DEMO_STEWARD = { handle: 'steward', name: 'Demo Steward', blurb: 'Approves for demo people who have no passkey' } as const;

const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const need = (k: string): string => { const v = process.env[k]; if (!v) { console.error(`${k} is required`); process.exit(2); } return v; };

const estate = arg('estate') ?? '';
if (!/^[a-z][a-z0-9-]{1,30}$/.test(estate)) { console.error('usage: demo-people.mts --estate <id> [--project <name>] [--redeploy] [--repo org/repo]'); process.exit(2); }
const project = arg('project') ?? `${estate}-home`;
// The demo settings are the DECLARATION's (spec 448 §D), never this script's: a production estate gets no demo people.
let declaration: EstateDeclaration;
try { declaration = JSON.parse(readFileSync(`estates/${estate}.estate.json`, 'utf8')) as EstateDeclaration; } catch { console.error(`estates/${estate}.estate.json is required — the declaration decides whether this estate has demo people`); process.exit(2); }
const declFindings = demoSettingFindings(declaration);
if (declFindings.length) { console.error(`estates/${estate}.estate.json: ${declFindings.map((f) => `${f.what} ${f.detail}`).join('; ')}`); process.exit(2); }
const homeVars = deriveHomeVars(declaration);
if (homeVars.DEMO_PERSONAS_ENABLED !== 'true') { console.error(`${estate} does not declare demo people (stage ${declaration.stage}) — nothing to do`); process.exit(2); }
const redeploy = process.argv.includes('--redeploy');
const repo = arg('repo') ?? 'agentictrustlabs/ap-home';
const RPC = need('RPC_URL');
const funder = need('FUNDER_PRIVATE_KEY') as Hex;
const cloudHome = declaration.homeProvider === 'cloudflare';
if (cloudHome && (project !== estate+'-home' || redeploy)) throw Error('Use the reserved Cloudflare Home and the estate deployment workflow');
const token = cloudHome ? '' : need('VERCEL_TOKEN');
const team = process.env.VERCEL_TEAM_ID ?? '';

const vercel = async (path: string, init?: RequestInit) => {
  const url = `https://api.vercel.com${path}${team ? `${path.includes('?') ? '&' : '?'}teamId=${team}` : ''}`;
  return fetch(url, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init?.headers ?? {}) } });
};

// What the Home already has (names only; Vercel never returns a sensitive value).
const { homeSecrets, installSettings } = await import('./cloudflare-home.mts');
const listed = cloudHome ? null : await vercel(`/v9/projects/${project}/env`);
if (listed && !listed.ok) { console.error(`Vercel would not list ${project}'s settings (${listed.status})`); process.exit(1); }
const have = listed === null ? homeSecrets(project) : new Set(((await listed.json()) as { envs?: { key: string }[] }).envs?.map((e) => e.key) ?? []);

const vars: { key: string; value: string; type: 'sensitive' | 'plain'; target: string[] }[] = [];
const target = ['production', 'preview'];

const stewardOnly = process.argv.includes('--steward-only');
const dep = JSON.parse(readFileSync(process.env.DEPLOYMENT_FILE ?? createRequire(import.meta.url).resolve(`@ap-home/deployments/json/${process.env.DEPLOYMENT ?? declaration.deployment ?? declaration.town ?? 'faithchain'}`), 'utf8')) as {
  chainId: number; entryPoint: Address; agentAccountFactory: Address;
};
const client = new AgentAccountClient({ pollingIntervalMs: CHAIN_POLL_MS, rpcUrl: RPC, chainId: dep.chainId, entryPoint: dep.entryPoint, factory: dep.agentAccountFactory });
/** A fresh key, its Smart Agent deployed (paid by the funder), seen on chain. The key goes only into the Vercel secret. */
async function makePerson(p: { handle: string; name: string; blurb: string }): Promise<{ sa: string; eoaPrivateKey: Hex; name: string; blurb: string }> {
  const key = generatePrivateKey();
  const spec = { custodians: [privateKeyToAccount(key).address] as readonly Address[], salt: 0n };
  const sa = await client.getAddressForAgentAccount(spec);
  await client.createAgentAccountFromPrivateKey(spec, funder);
  let ok = false;
  for (let i = 0; i < 10 && !ok; i++) { ok = await client.isDeployed(sa).catch(() => false); if (!ok) await new Promise((r) => setTimeout(r, 1500)); }
  if (!ok) { console.error(`${p.handle}: the account was not visible on chain after creating it`); process.exit(1); }
  console.log(`${p.name.padEnd(14)} ${sa}`);
  return { sa: sa.toLowerCase(), eoaPrivateKey: key, name: p.name, blurb: p.blurb };
}
if (stewardOnly) {
  // the steward alone (scripts/provision-demo-steward.mts): the roster is left as it is
} else if (have.has('DEMO_PERSONA_KEYS')) {
  console.log(`${project} already has demo people — kept`);
} else {
  const roster: Record<string, { sa: string; eoaPrivateKey: Hex; name: string; blurb: string }> = {};
  for (const p of DEMO_PEOPLE) roster[p.handle] = await makePerson(p);
  vars.push({ key: 'DEMO_PERSONA_KEYS', value: JSON.stringify(roster), type: 'sensitive', target });
}
// The estate's demo steward, in its own secret (review B1) — made once; a Home that has one keeps it.
if (have.has('DEMO_PERSONA_KEYS_STEWARD')) {
  console.log(`${project} already has a demo steward — kept`);
} else {
  const s = await makePerson(DEMO_STEWARD);
  vars.push({ key: 'DEMO_PERSONA_KEYS_STEWARD', value: JSON.stringify({ [DEMO_STEWARD.handle]: s }), type: 'sensitive', target });
  console.log(`demo steward: ${s.sa}`); // read by provision-demo-steward.mts
}
vars.push({ key: 'NEXT_PUBLIC_ENABLE_DEMO_PEOPLE', value: 'true', type: 'plain', target });
// The roster is inert without these (spec 448 rule 3 / §D); their values are the declaration's.
for (const [key, value] of Object.entries(homeVars)) vars.push({ key, value, type: 'plain', target });
// The stage, and the steward once declared (review B1) — the declaration's, read only by the Home's server.
for (const [key, value] of Object.entries(deriveHomeEstateVars(declaration))) vars.push({ key, value, type: 'plain', target });
if (!have.has('GOOGLE_CLIENT_ID')) vars.push({ key: 'NEXT_PUBLIC_CREDENTIAL_METHODS', value: 'email', type: 'plain', target });

if (cloudHome) installSettings(project,Object.fromEntries(vars.map(v=>[v.key,v.value])));
const put = cloudHome ? {status:200} : await vercel(`/v10/projects/${project}/env?upsert=true`, { method: 'POST', body: JSON.stringify(vars) });
if (put.status >= 300) { console.error(`Vercel refused the demo-people settings (${put.status})`); process.exit(1); }
console.log(`set on ${project}: ${vars.map((v) => v.key).join(', ')}`);

if (redeploy) {
  const [org, name] = repo.split('/');
  const dep = (await (await vercel('/v13/deployments', { method: 'POST', body: JSON.stringify({ name: project, project, target: 'production', gitSource: { type: 'github', org, repo: name, ref: process.env.AP_HOME_REF || 'master' } }) })).json()) as { id?: string; error?: { message?: string } };
  if (!dep.id) { console.error(`Vercel would not start the Home's build: ${dep.error?.message ?? 'no deployment id'}`); process.exit(1); }
  for (let i = 0; i < 120; i++) {
    const st = (await (await vercel(`/v13/deployments/${dep.id}`)).json()) as { readyState?: string };
    if (st.readyState === 'READY') { console.log(`${project} rebuilt`); process.exit(0); }
    if (st.readyState === 'ERROR' || st.readyState === 'CANCELED') { console.error(`the Home's build ${st.readyState.toLowerCase()}`); process.exit(1); }
    await new Promise((r) => setTimeout(r, 10_000));
  }
  console.error('the Home did not finish building in 20 minutes'); process.exit(1);
}
