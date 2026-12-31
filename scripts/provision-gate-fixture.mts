/**
 * THE GATE FIXTURE OF A ONE-CLICK ESTATE, MADE TRUE AND WRITTEN — one command, no hand-written JSON.
 *
 *   TOWN_DESCRIPTOR_URL=https://<town>-town-agent…/.well-known/ap-town.json TOWN_DESCRIPTOR_SIGNER=0x… \
 *     npx tsx scripts/provision-gate-fixture.mts --estate <id> --out <file.json> \
 *       [--claimed <file>] [--from <fixture.json>] [--names maya=mayaxk157t.me,…] [--fund 100] [--dry-run]
 *
 * THE PERSON'S NAME comes from the run that claimed it, never from a lookup: on a Commons-rooted estate the name lives
 * on the Commons chain, so the Home's reverse lookup finds nothing and a gate falls back to `<handle>.me`, which is
 * nobody's. tests/e2e-new-estate/claim-name.spec.ts writes the name it claimed to E2E_CLAIMED_FILE; this reads that file
 * (`--claimed <file>`, else E2E_CLAIMED_FILE) as the name of E2E_PERSONA (default: the steward), and writes it into
 * `names`, with the A2A_ENDPOINT / TARGET the edge gates address under `$env`. `--names` / `--from` say it by hand.
 *
 * For an estate the one-click build made (generation 5, its town publishing a descriptor, names rooted at AP Commons),
 * where `scripts/provision-estate-fixtures.mts` does not fit: that one is faithchain's (CHAIN_NAME, `.treasury` and
 * `.org` names it charters and finds by name). Here nothing is found by name. Every role is an AGENT, addressed by its
 * address, chartered (when it is not there yet) through its person's OWN Ask at the estate's Home with the plan
 * supplied, the mandate signed by her demo custodian through the Home's persona-sign — the way a person would:
 *
 *   • the chain and its contracts: the town's signed descriptor (TOWN_DESCRIPTOR_URL, checked against
 *     TOWN_DESCRIPTOR_SIGNER) and the runtime's /health, via scripts/lib/gate-chain.mts — never another chain's;
 *   • the people: the estate's demo roster (`/connect/demo-personas`), in its order — steward, member, member2,
 *     outsider; the payee owner is member2 and the invitee member (or `--from`'s `people`, a file naming them);
 *   • `treasuries.own`: the steward's person-treasury (the one her first sign-in made, else one `treasury.create`
 *     charters); `ownOther` only if she already holds a second (see step 1: a nameless second treasury cannot be
 *     marked her payer, so it is not made); `treasuries.payee`: the payee owner's (made the same way when she has none);
 *   • `org`: an organization the steward stewards (`organization.create`, parent = her own agent) — on a priced or
 *     Commons-rooted root the runtime deploys it NAMELESS (`nameLater`), and the fixture names it by its address;
 *   • `workspace`: the organization — where the steward asks for a team to be chartered (the run gates' addressee);
 *   • each new agent is recorded in its person's tree (`/connect/related-orgs`, with the stewardship grant the genesis
 *     approved — what the Home's Ask writes on `done`) and gets its vault key (spec 278), as the Home's ceremony does;
 *   • each of them is TYPED on this chain (`atl:agentType`: treasury / org), written by the agent itself and signed by
 *     its custodian at the Home — a nameless agent carries no type, and a payment to an untyped account is refused;
 *   • the steward's `own` treasury holds demo USDC (`treasury.fund`: the town's demo token is a faucet mint in the
 *     funder's name, no one is debited) — a payer holding 0 is refused before it parks;
 *   • a payment that names no payer parks on its mandate (probed, never signed); if it asks which account instead, `own`
 *     is declared her primary payer (`treasury.primary.declare`).
 * Then the file is WRITTEN: every role the gates read, and every role this estate does not hold as an explicit null,
 * so scripts/fixture.mts never lends it one of Faithnet's (it would not exist on this chain).
 *
 * Idempotent: an agent already there is kept (found in the person's own links), a funded treasury is not funded again,
 * a primary payer already set is left. Run it again after anything fails.
 *
 * What it does NOT do, said: members of the organization (the invitation path names the invitee by a `.me` name, and a
 * demo person on a Commons-rooted estate holds none until one is bought), a peer organization, teams, a specialist, a
 * ministry, a routine agent, an outside runtime, a forge connector and a public index: null in the file, so the gates
 * that need them skip by name.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createPublicClient, encodeFunctionData, erc20Abi, formatUnits, http, keccak256, toBytes, type Address, type Hex } from 'viem';
import { buildDeclareAgentTypeCalls } from '@agenticprimitives/agent-naming';
import { hashDelegation, ROOT_AUTHORITY, type Caveat, type Delegation, type MandateRequirementV1 } from '@agenticprimitives/delegation';
import { gateMandateCaveats } from './lib/mandate-caveats.mts';
import { gateChain } from './lib/gate-chain.mts';
import { runtimeOf, vaultOf } from './lib/estate-hosts.mts';
import type { EstateDeclaration } from './estate-shape.mts';
import type { GateFixtureV1 } from './fixture.mts';
import { CHAIN_POLL_MS } from './lib/chain-poll.mts';

const arg = (k: string): string | undefined => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const fail = (m: string): never => { console.error(`\n✗ ${m}`); process.exit(1); };
const DRY = process.argv.includes('--dry-run');
const ROOT = resolve(new URL('..', import.meta.url).pathname);

const ESTATE = arg('estate') ?? fail('usage: provision-gate-fixture.mts --estate <id> --out <file.json> [--from <fixture.json>] [--names h=name.me,…] [--fund 100] [--dry-run]');
const OUT = arg('out') ?? fail('--out <file.json> is required: the fixture this writes');
const declFile = resolve(ROOT, 'estates', `${ESTATE}.estate.json`);
if (!existsSync(declFile)) fail(`${declFile} is missing — the estate's declaration (git show origin/estate/${ESTATE}:estates/${ESTATE}.estate.json > estates/${ESTATE}.estate.json; never commit it)`);
const D = JSON.parse(readFileSync(declFile, 'utf8')) as EstateDeclaration & { hosts?: { runtime?: string; vault?: string; edge?: string; homeMcp?: string } };
if (!process.env.TOWN_DESCRIPTOR_URL) fail('TOWN_DESCRIPTOR_URL is required: the town\'s signed descriptor is where this estate\'s chain and contracts come from');
const HOME = (process.env.HOME_URL ?? `https://${D.homeHost}`).replace(/\/+$/, '');
const A2A = (process.env.A2A_URL ?? runtimeOf(D)).replace(/\/+$/, '');
const HOME_MCP = (process.env.HOME_MCP_URL ?? D.hosts?.homeMcp ?? `https://home-mcp.${D.zone}`).replace(/\/+$/, '');
const EDGE = (D.hosts?.edge ?? `https://edge.${D.zone}`).replace(/\/+$/, '');
const VAULT = vaultOf(D).replace(/\/+$/, '');
const FROM = arg('from');
const prior = (FROM && existsSync(FROM) ? JSON.parse(readFileSync(FROM, 'utf8')) : {}) as Partial<GateFixtureV1> & Record<string, unknown>;
if (prior.home && String(prior.home).replace(/\/+$/, '') !== HOME) fail(`${FROM} is about ${String(prior.home)}, not ${HOME}`);
const FUND_USDC = arg('fund') ?? '100';

// ── the chain: the town's own, checked ──
const GC = await gateChain(A2A);
const CHAIN = GC.chainId;
const E = GC.enforcers;
const USDC = String(GC.record.mockUsdc ?? '') as Address;
// The Home's own delegation helpers read the chain from the environment at import — set before the import.
process.env.NEXT_PUBLIC_CHAIN_ID = String(CHAIN);
process.env.NEXT_PUBLIC_CONTRACTS_JSON = JSON.stringify(GC.record);

const j = async (r: Response) => { const t = await r.text(); try { return JSON.parse(t); } catch { return { _raw: t.slice(0, 250), _status: r.status }; } };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const lc = (a: string) => a.toLowerCase() as Address;

// ── the people ──
type Persona = { handle: string; sa: string; custodian?: string };
const personas = (((await j(await fetch(`${HOME}/connect/demo-personas`))) as { personas?: Persona[] }).personas ?? []).filter((p) => p.handle !== 'steward');
if (personas.length < 4 && !prior.people) fail(`${HOME} lists ${personas.length} demo people; the gates need four (steward, member, member2, outsider)`);
const people: GateFixtureV1['people'] = (prior.people as GateFixtureV1['people'] | undefined) ?? {
  steward: personas[0]!.handle, member: personas[1]!.handle, member2: personas[2]!.handle, outsider: personas[3]!.handle,
  payeeOwner: personas[2]!.handle, invitee: personas[1]!.handle,
};
const names: Record<string, string> = { ...((prior.names as Record<string, string> | undefined) ?? {}) };
for (const pair of (arg('names') ?? '').split(',').filter(Boolean)) { const [h, n] = pair.split('='); if (h && n) names[h.trim()] = n.trim(); }
// The name the e2e claim run bought for its person (one line, `<label>.me`), read — never looked up.
const CLAIMED = arg('claimed') ?? process.env.E2E_CLAIMED_FILE;
if (CLAIMED) {
  if (!existsSync(CLAIMED)) fail(`${CLAIMED} (the claim run's E2E_CLAIMED_FILE) does not exist — run tests/e2e-new-estate/claim-name.spec.ts with E2E_CLAIMED_FILE set first`);
  const claimed = readFileSync(CLAIMED, 'utf8').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*\.me$/.test(claimed)) fail(`${CLAIMED} holds "${claimed.slice(0, 60)}", not a <label>.me name`);
  const holder = arg('claimed-for') ?? process.env.E2E_PERSONA ?? people.steward;
  names[holder] = claimed;
  console.log(`${holder}'s name: ${claimed} (from ${CLAIMED})`);
}
const custodianOf = (handle: string): Address => { const p = personas.find((x) => x.handle === handle); if (!p?.custodian) fail(`${handle} is not a demo person at ${HOME} (or has no custodian)`); return lc(p!.custodian!); };

const csrfRes = await fetch(`${HOME}/a2a/auth/csrf`, { headers: { origin: HOME } });
const csrf = (await j(csrfRes)) as { token?: string };
const H = { 'content-type': 'application/json', origin: HOME, cookie: (csrfRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '', 'x-csrf-token': csrf.token ?? '' };
// A genesis waits on its userOp receipt; Vercel's rewrite can answer 502 first (create-organization-via-home.mts). A2A_DIRECT=1 talks to the runtime.
const A2A_BASE = process.env.A2A_DIRECT ? A2A : `${HOME}/a2a`;
const post = async (path: string, body: unknown) => j(await fetch(`${A2A_BASE}${path}`, { method: 'POST', headers: H, body: JSON.stringify(body) }));

interface Session { handle: string; token: string; me: Address; custodian: Address; sign: (d: Hex) => Promise<Hex> }
async function signIn(handle: string): Promise<Session> {
  const si = await j(await fetch(`${HOME}/connect/demo-signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle, client_id: 'demo-web' }) }));
  if (!si.homeSession) fail(`${handle} could not sign in at ${HOME}: ${String(si.error ?? si._status ?? 'no session')}`);
  const token = String(si.homeSession);
  const sign = async (digest: Hex): Promise<Hex> => { const b = await j(await fetch(`${HOME}/connect/persona-sign`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ digest }) })); if (!b.signature) throw new Error(`persona-sign (${handle}): ${String(b.error ?? b.reason ?? 'refused')}`); return b.signature as Hex; };
  return { handle, token, me: lc(String(si.agent)), custodian: custodianOf(handle), sign };
}
type Link = { orgAgent: string; orgName?: string; relationship?: string; kind?: string; parent?: string };
const linksOf = async (s: Session): Promise<Link[]> => (((await j(await fetch(`${HOME}/connect/related-orgs?surface=any`, { headers: { authorization: `Bearer ${s.token}` } }))).orgs ?? []) as Link[]);
/** Her agents of a kind she stewards. An Ask-chartered organization is recorded as `organization` (recordedKind), the
 *  Home's own create as `org`: both are one. */
const stewarded = async (s: Session, ...kinds: string[]): Promise<Address[]> => (await linksOf(s)).filter((o) => kinds.includes(String(o.kind)) && o.relationship === 'steward').map((o) => lc(o.orgAgent));

type Reply = { kind?: string; error?: string; text?: string; runRef?: string; resumeToken?: string; requirement?: MandateRequirementV1; delegator?: Address; delegate?: Address; alsoApprove?: Array<{ digest: Hex }>; prompt?: { kind?: string; digest?: Hex; prompt?: string; stepRef?: string; fields?: unknown; signer?: string; payload?: unknown }; result?: unknown };

/** One act through a person's agent: the plan supplied, the mandate signed on the one-prompt path, the custodian and
 *  signature prompts answered by her own demo custodian (provision-estate-fixtures.mts's `act`, on this chain). */
async function act(s: Session, addressee: Address, message: string, toolId: string, args: Record<string, unknown>): Promise<Reply> {
  if (DRY) { console.log(`  [dry-run] ${s.handle} @ ${addressee.slice(0, 10)}…: ${toolId} ${JSON.stringify(args)}`); return { kind: 'done' }; }
  let r = await post('/harness/ask', { session: s.token, addressee, message, plan: { steps: [{ toolId, args }] } });
  let rep = r.reply as Reply | undefined;
  console.log(`  ask → ${rep?.kind ?? r.error ?? r._status}${rep?.error ? ` ${rep.error}` : ''}`);
  for (let round = 0; round < 8; round++) {
    if (rep?.kind === 'authority_required' && rep.requirement && rep.delegator && rep.delegate) {
      const caveats: Caveat[] = gateMandateCaveats(rep.requirement, E);
      let salt = 0n; for (const b of randomBytes(16)) salt = (salt << 8n) | BigInt(b);
      const mandate: Delegation = { delegator: rep.delegator, delegate: rep.delegate, authority: ROOT_AUTHORITY, caveats, salt, signature: '0x' };
      const a = await post('/harness/authorize', { session: s.token, delegator: rep.delegator, digests: [hashDelegation(mandate, CHAIN, E.delegationManager), ...(rep.alsoApprove ?? []).map((x) => x.digest)] });
      if (a.ok !== true) fail(`authorize build: ${JSON.stringify(a).slice(0, 300)}`);
      const b2 = await post('/harness/authorize', { session: s.token, delegator: rep.delegator, userOp: a.userOp, signature: await s.sign(a.userOpHash as Hex) });
      if (b2.ok !== true) fail(`authorize submit: ${JSON.stringify(b2).slice(0, 300)}`);
      mandate.signature = '0x03';
      console.log(`  ${s.handle} signed the mandate (tx ${String(b2.txHash).slice(0, 18)}…)`);
      r = await post('/harness/ask', { session: s.token, addressee, runRef: rep.runRef, presented: { ...mandate, salt: salt.toString() } });
      rep = r.reply as Reply | undefined;
      console.log(`  resume → ${rep?.kind ?? r.error ?? r._status}${rep?.error ? ` ${rep.error}` : ''}${rep?.prompt?.prompt ? ` "${rep.prompt.prompt.slice(0, 100)}"` : ''}`);
      continue;
    }
    if (rep?.kind === 'prompt' && rep.prompt?.kind === 'data' && Array.isArray(rep.prompt.fields)) {
      const fields = rep.prompt.fields as Array<{ name: string; type?: string }>;
      const cred = fields.find((f) => f.type === 'credential');
      if (!cred || fields.length !== 1) fail(`the act asks for data a script cannot answer: ${JSON.stringify(rep.prompt).slice(0, 300)}`);
      r = await post('/harness/ask', { session: s.token, addressee, runRef: rep.runRef, supplied: [{ stepRef: rep.resumeToken ?? rep.prompt.stepRef, data: { [cred!.name]: { kind: 'eoa', address: s.custodian } } }] });
      rep = r.reply as Reply | undefined;
      console.log(`  custodian supplied → ${rep?.kind ?? r.error ?? r._status}${rep?.error ? ` ${rep.error}` : ''}`);
      continue;
    }
    if (rep?.kind === 'prompt' && rep.prompt?.kind === 'signature' && rep.prompt.digest) {
      const p = rep.prompt;
      r = await post('/harness/ask', { session: s.token, addressee, runRef: rep.runRef, supplied: [{ stepRef: rep.resumeToken ?? p.stepRef, signature: { digest: p.digest, signer: p.signer ?? s.custodian, signature: await s.sign(p.digest as Hex), ...(p.payload !== undefined ? { payload: p.payload } : {}) } }] });
      rep = r.reply as Reply | undefined;
      console.log(`  signed → ${rep?.kind ?? r.error ?? r._status}${rep?.error ? ` ${rep.error}` : ''}`);
      continue;
    }
    break;
  }
  if (rep?.kind !== 'done' && rep?.kind !== 'answer') fail(`${toolId} did not finish: ${JSON.stringify(r).slice(0, 700)}`);
  return rep!;
}

/** Charter a child agent of `s` (an organization or a treasury) and record it in her tree as the Home's Ask does on
 *  `done` (apps/home/src/home/ask-record.ts): kind, parent and the stewardship grant the genesis approved. */
async function charter(s: Session, toolId: 'organization.create' | 'treasury.create', noun: string, label: string): Promise<Address | null> {
  console.log(`── ${s.handle} charters ${noun === 'organization' ? 'an' : 'a'} ${noun} (${label}) ──`);
  const rep = await act(s, s.me, `create ${noun === 'organization' ? 'an' : 'a'} ${noun} called ${label}`, toolId, { parent: s.me, label });
  if (DRY) return null;
  const res = (rep.result ?? {}) as { agent?: string; name?: string; kind?: string; parent?: string; person?: string; nameLater?: boolean; stewardshipDelegation?: unknown };
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(res.agent ?? ''))) fail(`${toolId} finished but names no agent: ${JSON.stringify(rep.result).slice(0, 300)}`);
  const agent = lc(res.agent!);
  const rec = await j(await fetch(`${HOME}/connect/related-orgs`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}` },
    body: JSON.stringify({ person: res.person ?? s.me, orgAgent: agent, orgName: res.name ?? '', purpose: noun === 'treasury' ? 'treasury' : 'organization', kind: res.kind ?? (noun === 'treasury' ? 'person-treasury' : 'org'), parent: res.parent ?? s.me, relationship: 'steward', requestedBy: 'provision-gate-fixture', ...(res.stewardshipDelegation ? { stewardshipDelegation: res.stewardshipDelegation } : {}) }),
  }));
  if (rec.ok !== true && !rec.link && !rec.orgAgent) fail(`${agent} exists, but recording it in ${s.handle}'s tree failed: ${JSON.stringify(rec).slice(0, 200)}`);
  console.log(`  ✓ ${agent}${res.name ? ` (${res.name})` : ''}${res.nameLater ? ' — deployed nameless (its name is bought later)' : ''}, recorded in ${s.handle}'s tree`);
  return agent;
}

/** The agent's vault key (spec 278) — the Home's ceremony binds it; a scripted charter does not. */
async function bindVaultKey(s: Session, sa: Address, what: string): Promise<void> {
  const kb = await j(await fetch(`${HOME}/mcp-bind/custody/vault-key/is-bound?owner=${sa}`)) as { bound?: boolean; allowedResources?: string[] };
  if (kb.bound === true && (kb.allowedResources ?? []).includes('vault:*')) { console.log(`  ${what}: vault key already bound`); return; }
  if (DRY) { console.log(`  [dry-run] would bind ${what}'s vault key`); return; }
  const { buildVaultKeyAuthorization, toWire } = await import('../apps/home/src/lib/delegation');
  const info = await j(await fetch(`${HOME}/mcp-bind/custody/vault-key/server-info`)) as { serverId?: string; serverKey?: string; defaultResources?: string[]; classificationCeiling?: string; ops?: ('read' | 'write')[] };
  const issuedAt = Math.floor(Date.now() / 1000);
  const challenge = keccak256(toBytes(['demo-mcp:vault-key-provision:v1', sa, String(issuedAt)].join('\n')));
  const prov = await j(await fetch(`${HOME}/mcp-bind/custody/vault-key/provision`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ owner: sa, issuedAt, proof: await s.sign(challenge) }) })) as { ok?: boolean; kmsKeyRef?: string; error_description?: string; detail?: string };
  if (!prov.ok || !prov.kmsKeyRef) fail(`${what}: vault key provision — ${prov.error_description ?? prov.detail ?? 'failed'}`);
  const serverKey = String(info.serverKey ?? '');
  if (!/^0x[0-9a-fA-F]{40}$/.test(serverKey) || /^0x0{39}[0-9a-f]$/i.test(serverKey)) fail('vault server-info names no real delegate — refusing to bind to a placeholder');
  const params = { vaultId: String(info.serverId ?? '').trim() || 'demo-mcp', kmsKeyRef: prov.kmsKeyRef!, serverKey: serverKey as Address, allowedResources: info.defaultResources ?? ['person-pii', 'org-sensitive', 'profile', 'vault:*'], classificationCeiling: info.classificationCeiling ?? 'regulated.high', ops: info.ops ?? ['read', 'write'] as ('read' | 'write')[] };
  const { delegation, digest, expiresAt } = buildVaultKeyAuthorization(sa, params);
  delegation.signature = await s.sign(digest);
  const bound = await j(await fetch(`${HOME}/mcp-bind/custody/vault-key/bind`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ owner: sa, vaultId: params.vaultId, kmsKeyRef: params.kmsKeyRef, allowedResources: params.allowedResources, classificationCeiling: params.classificationCeiling, ops: params.ops, expiresAt, authorization: toWire(delegation) }) })) as { ok?: boolean; reason?: string; error?: string };
  if (bound.ok !== true) fail(`${what}: vault key bind — ${bound.reason ?? bound.error ?? 'failed'}`);
  console.log(`  ✓ ${what}: vault key bound`);
}

/** THE AGENT'S TYPE on this chain (`atl:agentType`, spec 346 §3.6 1b), written by the agent itself in a sponsored userOp its
 *  custodian signs at her Home (declare-agent-type-via-home.mts, without a relay key: the Home's build/submit-call-userop).
 *  A nameless genesis declares none (the name purchase does), and neither does the treasury a first sign-in makes, so the
 *  runtime refuses to pay one: "… has no agent type recorded on eip155:…, so it cannot be shown to be a treasury". The type
 *  says WHAT the address is; it names no owner (that is the charteredUnder edge, left off for a nameless agent). */
const PROFILE_ABI = [{ type: 'function', name: 'isRegistered', stateMutability: 'view', inputs: [{ name: 'agent', type: 'address' }], outputs: [{ type: 'bool' }] }, { type: 'function', name: 'getBytes32Property', stateMutability: 'view', inputs: [{ name: 'agent', type: 'address' }, { name: 'predicate', type: 'bytes32' }], outputs: [{ type: 'bytes32' }] }] as const;
const EXECUTE_ABI = [{ type: 'function', name: 'execute', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }], outputs: [] }] as const;
const pub = createPublicClient({ pollingInterval: CHAIN_POLL_MS, transport: http(`${A2A}/rpc`) });
async function declareType(s: Session, agent: Address, type: 'treasury' | 'org', what: string): Promise<void> {
  const resolver = String(GC.record.agentProfileResolver ?? '') as Address;
  if (!/^0x[0-9a-fA-F]{40}$/.test(resolver)) fail(`the town's record names no agentProfileResolver: ${what}'s type cannot be declared`);
  const registered = (await pub.readContract({ address: resolver, abi: PROFILE_ABI, functionName: 'isRegistered', args: [agent] }).catch(() => false)) === true;
  const now = registered ? String(await pub.readContract({ address: resolver, abi: PROFILE_ABI, functionName: 'getBytes32Property', args: [agent, keccak256(toBytes('atl:agentType'))] }).catch(() => '0x')) : '0x';
  if (!/^0x0*$/.test(now)) { console.log(`  ${what}: its type is recorded`); return; }
  if (DRY) { console.log(`  [dry-run] would declare ${what} a ${type}`); return; }
  const calls = buildDeclareAgentTypeCalls({ profileResolver: resolver, agent, agentType: type, registered, displayName: '' } as Parameters<typeof buildDeclareAgentTypeCalls>[0]) as Array<{ to: Address; value?: bigint; data: Hex }>;
  for (const c of calls) {
    const callData = encodeFunctionData({ abi: EXECUTE_ABI, functionName: 'execute', args: [c.to, c.value ?? 0n, c.data] });
    let tx: string | undefined;
    for (let attempt = 0; attempt < 4 && !tx; attempt++) {
      const b = await post('/account/build-call-userop', { sender: agent, callData, session: s.token }) as { ok?: boolean; userOpHash?: Hex; userOp?: Record<string, unknown>; error?: string };
      if (!b.ok || !b.userOpHash) { if (attempt === 3) fail(`${what}: build — ${b.error ?? 'refused'}`); await sleep(2000); continue; }
      const out = await post('/account/submit-call-userop', { userOp: { ...b.userOp, signature: await s.sign(b.userOpHash) }, session: s.token }) as { ok?: boolean; transactionHash?: string; error?: string; detail?: string };
      if (out.ok) tx = out.transactionHash ?? '(no hash)';
      else if (attempt === 3 || !/nonce|AA25|replacement/i.test(`${out.error ?? ''}${out.detail ?? ''}`)) fail(`${what}: submit — ${out.error ?? ''} ${out.detail ?? ''}`);
      else await sleep(3000);
    }
    console.log(`  ${what}: ${c.data.slice(0, 10)} → profile resolver (tx ${String(tx).slice(0, 18)}…)`);
  }
  let typed = false;
  for (let i = 0; i < 10 && !typed; i++) { await sleep(1500); typed = !/^0x0*$/.test(String(await pub.readContract({ address: resolver, abi: PROFILE_ABI, functionName: 'getBytes32Property', args: [agent, keccak256(toBytes('atl:agentType'))] }).catch(() => '0x'))); }
  if (!typed) fail(`${what}: its type was sent but is not recorded`);
  console.log(`  ✓ ${what}: declared ${type === 'org' ? 'an organization' : 'a treasury'}`);
}

const steward = await signIn(people.steward);
console.log(`estate ${ESTATE} · ${HOME} · eip155:${CHAIN} · steward ${people.steward} ${steward.me}${DRY ? ' · DRY RUN' : ''}`);

// 1. the steward's treasury — ONE. A payment that names no payer is paid from her only treasury; with two it asks
// which, unless one carries the public `ap:primaryPayer` mark — and the mark lives on the charteredUnder edge, which an
// UNNAMED treasury does not get (spec 338 / ADR-0056: nameless is unlisted by choice; backfill-chartered-under skips it).
// So a second, nameless treasury would turn every payment gate into a question. `ownOther` is kept only if she already
// holds one (then her payer must be marked, below); this script does not make it.
let own = await stewarded(steward, 'person-treasury');
if (!own.length) {
  const t = await charter(steward, 'treasury.create', 'treasury', `${people.steward}-gates-1`);
  if (t) { await bindVaultKey(steward, t, `${people.steward}'s treasury ${t}`); own = [t]; }
}
// 2. the payee's
const payeeOwner = people.payeeOwner === people.steward ? steward : await signIn(people.payeeOwner);
let payee: Address | null = (await stewarded(payeeOwner, 'person-treasury'))[0] ?? null;
if (!payee) { payee = await charter(payeeOwner, 'treasury.create', 'treasury', `${people.payeeOwner}-gates-1`); if (payee) await bindVaultKey(payeeOwner, payee, `${people.payeeOwner}'s treasury`); }
// 3. the organization (and the workspace: the organization she stewards is where she asks for a team)
let org: Address | null = (await stewarded(steward, 'org', 'organization'))[0] ?? null;
if (!org) { org = await charter(steward, 'organization.create', 'organization', `${ESTATE}-gates`); if (org) await bindVaultKey(steward, org, `the organization ${org}`); }
else console.log(`${people.steward} stewards the organization ${org} — kept`);

// 3b. every role's agent is typed on this chain — a payment moves only between accounts the runtime can tell are treasuries
console.log('── the agents\' types on this chain ──');
for (const t of own) await declareType(steward, t, 'treasury', `${people.steward}'s treasury ${t}`);
if (payee) await declareType(payeeOwner, payee, 'treasury', `${people.payeeOwner}'s treasury ${payee}`);
if (org) await declareType(steward, org, 'org', `the organization ${org}`);

// 4. `own` holds demo USDC — the town's demo token mints in the funder's name (a faucet; no one is debited)
const PAYER = own[0] ?? null;
if (PAYER && /^0x[0-9a-fA-F]{40}$/.test(USDC)) {
  const held = Number(formatUnits(await pub.readContract({ address: USDC, abi: erc20Abi, functionName: 'balanceOf', args: [PAYER] }).catch(() => 0n), 6));
  if (held >= 10) console.log(`${PAYER} holds ${held} USDC`);
  else {
    console.log(`── ${PAYER} holds ${held} USDC: ${people.steward} funds it with ${FUND_USDC} demo USDC ──`);
    await act(steward, steward.me, `fund ${PAYER} with ${FUND_USDC} usdc`, 'treasury.fund', { funder: steward.me, asset: USDC, treasury: PAYER, usdc: FUND_USDC });
  }
} else if (!USDC) console.log('the town\'s record names no demo token (mockUsdc): the payment gates\' payer cannot be funded here');

// 5. `own` is her primary payer: probed with a payment the script never signs (a run that parks already has a payer)
if (PAYER && payee && !DRY) {
  const probe = await post('/harness/ask', { session: steward.token, addressee: steward.me, message: `send ${payee} 1 usdc (payer probe)`, plan: { steps: [{ toolId: 'treasury.payment.execute', args: { payee, usdc: '1' } }] } });
  const kind = String(probe.reply?.kind ?? probe.error ?? '');
  if (probe.reply?.runRef) await post('/harness/cancel', { session: steward.token, addressee: steward.me, runRef: probe.reply.runRef, note: 'payer probe' });
  if (kind === 'authority_required') console.log(`a payment with no payer already parks on its mandate (from ${String(probe.reply?.delegator ?? '?')})`);
  else {
    console.log(`── ${PAYER}: ${people.steward}'s primary payer (a payment with no payer ${kind === 'prompt' ? 'asked which account' : `ended ${kind}: ${String(probe.reply?.error ?? '').slice(0, 160)}`}) ──`);
    if (own.length > 1) console.log(`  she holds ${own.length} treasuries (${own.join(', ')}): the mark needs a charteredUnder edge, which a nameless treasury has none of — if this fails, retire the extra one from her tree (related-orgs { remove: true }) or name it`);
    const rep = await act(steward, steward.me, `pay from ${PAYER} by default`, 'treasury.primary.declare', { treasury: PAYER, role: 'payer', holder: steward.me, on: true });
    const res = (rep.result ?? {}) as { declared?: boolean; note?: string; alreadySet?: boolean };
    console.log(`  declared: ${res.declared}${res.alreadySet ? ' (already)' : ''}${res.note ? ` — ${res.note}` : ''}`);
    if (!res.declared) fail(`${PAYER} is not the primary payer on chain${res.note ? ` — ${res.note}` : ''}`);
  }
}

// 6. the file
const vaultInfo = await j(await fetch(`${HOME}/mcp-bind/custody/vault-key/server-info`)) as { serverId?: string };
// The edge gates address the steward's agent by its name: only a name she holds (never `<handle>.me` invented here).
const stewardName = names[people.steward];
const gateEnv: Record<string, string> = { HOME_URL: HOME, A2A_URL: A2A, HOME_MCP_URL: HOME_MCP, MCP_URL: VAULT, ...(stewardName ? { A2A_ENDPOINT: `${EDGE}/api/a2a/${stewardName}`, TARGET: stewardName } : {}) };
if (!stewardName) console.log(`no name for ${people.steward}: pass --claimed <E2E_CLAIMED_FILE> (or --names ${people.steward}=<label>.me) — the edge gates have no TARGET`);
const fixture: GateFixtureV1 & Record<string, unknown> = {
  $comment: `written by scripts/provision-gate-fixture.mts --estate ${ESTATE} at ${new Date().toISOString()} (eip155:${CHAIN}). Every role is an agent ON THIS CHAIN, by address; a null role is one this estate does not hold, and the gate that needs it skips by name.`,
  home: HOME, a2a: A2A, homeMcp: HOME_MCP, edge: EDGE,
  vaultServerId: String(vaultInfo.serverId ?? '').trim() || 'demo-mcp',
  people,
  ...(Object.keys(names).length ? { names } : {}),
  org: org ? { name: org, handle: org, agent: org } : (null as unknown as GateFixtureV1['org']),
  workspace: org ? { handle: org, agent: org } : (null as unknown as GateFixtureV1['workspace']),
  peerOrg: null,
  treasuries: { ...(own[0] ? { own: own[0] } : {}), ...(own[1] ? { ownOther: own[1] } : {}), ...(payee ? { payee } : {}) } as GateFixtureV1['treasuries'],
  specialist: null, ministry: null, team: null, team2: null,
  ambiguousWords: [],
  routineAgent: null,
  skillsRegistry: String(prior.skillsRegistry ?? 'https://skills-a2a-production.richardpedersen3.workers.dev'),
  acpRuntime: null, containerRuntime: null, forge: null,
  absent: { org: 'nobody-here-zz.org', svc: 'nobody-here-zz.svc' },
  publicKb: null,
  vault: VAULT,
  $env: gateEnv,
};
if (DRY) { console.log(`\n[dry-run] would write ${OUT}:\n${JSON.stringify(fixture, null, 1)}`); process.exit(0); }
writeFileSync(OUT, JSON.stringify(fixture, null, 1) + '\n');
console.log(`\n✓ ${OUT}: org/workspace ${org ?? '—'} · own ${own[0] ?? '—'} · ownOther ${own[1] ?? '—'} · payee ${payee ?? '—'}`);
console.log(`  the gates' environment:\n${Object.entries({ FIXTURE_JSON: resolve(OUT), ...gateEnv }).map(([k, v]) => `    export ${k}=${v}`).join('\n')}`);
