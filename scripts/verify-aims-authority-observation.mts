// LIVE GATE verify-aims-authority-observation — AIMS M13 (spec 450 §4: cached decisions no longer valid are not used;
// the authority observation R1–R5, the custody epoch in the key).
//
//   [HOME_URL=… A2A_URL=… FIXTURE_JSON=…] npx tsx scripts/verify-aims-authority-observation.mts
//
// Proves, at BOTH of the estate's act paths (the harness mandate verifier, and the A2A task door), with NO effect:
//
// 1. THE HARNESS. the steward asks her own agent to
// send the fixture's member one direct message (a supplied plan — no model plans it); the runtime asks for a mandate;
// the gate presents a mandate for exactly that plan whose signature is junk. The act is refused `not-live` — nothing is
// sent — and the refusal's receipt carries the chain reads the decision rested on: a revocation read and a signature
// read of THAT mandate's digest, for her account, on this estate's chain (as /health declares it), each naming a real
// block (number > 0, a non-zero hash) from the estate's provider, read FRESH for the act (`derivation: chain`, and a
// `notAfter` no later than the read: an act is never served from a cache, policy 0), with the account's code class and
// the custody epoch the verdict is keyed under (a contract names its epoch; an EOA-class account names none).
// Negative twin (live): the same receipt with its observations removed, the epoch stripped, the block zeroed, or the
// read marked `derived` (served from a cache) is refused by the same judge.
// 2. THE A2A TASK DOOR (apps/agent-runtime/src/a2a-door-observations.ts). The steward sends her own agent one delegated
// `echo` task over the estate's edge (an A2A 1.0 SendMessage carrying the delegated-task extension, under a grant she
// signs to herself naming her agent and the skill). The door's ADMISSION must rest on fresh reads of that grant's
// revocation and signature and of the message's signature, and its DISPATCH on a revocation read made immediately before
// the handler ran — each with a real block, the estate's provider, derivation chain, notAfter <= observedAt, and the code
// class with the custody epoch; the task's projection carries them to her (a party). Negative twins: the same live door
// observations, stripped as above, are refused by the same judge.
// What this gate does NOT see: the cache's key itself (an in-isolate value). That an entry dies when the epoch moves is
// the unit twin apps/vault/test/chain-readers-h1.test.ts ("a held verdict does not survive a custody rotation").
// Writes: one refused run record and its audit rows; one `echo` task (its artifact is the gate's own input) on the
// steward's agent. No chain transaction; the grant and the envelope are signed by her persona's custodian (persona-sign).
import { resolve } from 'node:path';
import { keccak256, toBytes, toHex, type Address, type Hex } from 'viem';
import { hashDelegation, ROOT_AUTHORITY, type Caveat, type Delegation, type MandateRequirementV1 } from '@agenticprimitives/delegation';
import { buildA2aGrantCaveats, hashA2aMessage } from '@agenticprimitives/a2a';
import { delegatedInputPart, withDelegatedTask } from '@agenticprimitives/a2a/standard';
import { fixture as fx, HOME, A2A, nameOf } from './fixture.mts';
import { estateForRuntime } from './lib/estate-hosts.mts';
import { gateChain } from './lib/gate-chain.mts';
import { gateMandateCaveats } from './lib/mandate-caveats.mts';

export interface ObservationLike {
  kind?: unknown; subject?: unknown; digest?: unknown; chainId?: unknown; blockNumber?: unknown; blockHash?: unknown;
  observedAt?: unknown; source?: unknown; codeClass?: unknown; custodyEpoch?: unknown; epochObservedAt?: unknown;
  notAfter?: unknown; derivation?: unknown; block?: unknown;
}

/** One observation, judged as an act's read: the principal's, of one of `digests`, on the estate's chain, at a real block
 *  from a confirmed provider, read fresh (derivation chain, notAfter <= observedAt), keyed by custody. */
function judgeObservation(o: ObservationLike, i: number, want: { subject: string; digests: string[]; chainId: number; now: number }, f: string[]): void {
    const at = `o${i} (${String(o.kind)})`;
    const block = o.blockNumber ?? o.block; // the receipt's evidence names it blockNumber; an audit-fields record, block
    if (String(o.subject ?? '').toLowerCase() !== want.subject) f.push(`${at}: subject ${String(o.subject)} is not the principal ${want.subject}`);
    if (!want.digests.includes(String(o.digest ?? '').toLowerCase())) f.push(`${at}: digest is not the presented grant's or message's`);
    if (Number(o.chainId) !== want.chainId) f.push(`${at}: chain ${String(o.chainId)}, the estate is ${want.chainId}`);
    if (!/^[1-9][0-9]*$/.test(String(block ?? ''))) f.push(`${at}: no real block number (${String(block)})`);
    if (!/^0x[0-9a-f]{64}$/i.test(String(o.blockHash ?? '')) || /^0x0{64}$/.test(String(o.blockHash))) f.push(`${at}: no real block hash`);
    if (typeof o.source !== 'string' || !o.source || o.source.startsWith('fail-closed') || /^https?:/i.test(o.source)) f.push(`${at}: source ${String(o.source)} is not a confirmed provider id`);
    if (o.derivation !== 'chain') f.push(`${at}: derivation ${String(o.derivation)} — an act must read the chain, never a cache`);
    const observedAt = Number(o.observedAt);
    if (!Number.isFinite(observedAt) || Math.abs(want.now - observedAt) > 10 * 60_000) f.push(`${at}: observedAt ${String(o.observedAt)} is not this request's`);
    if (!(Number(o.notAfter) <= observedAt)) f.push(`${at}: notAfter ${String(o.notAfter)} outlives the read — an act's freshness is 0`);
    if (!(Number(o.epochObservedAt) <= observedAt)) f.push(`${at}: the custody read (${String(o.epochObservedAt)}) is not before the verdict`);
    // R2: what the verdict is keyed under — a contract's custody epoch, or the EOA class (no epoch). Never neither.
    if (o.codeClass === 'contract') { if (!/^[0-9]+$/.test(String(o.custodyEpoch ?? ''))) f.push(`${at}: a contract account with no custody epoch`); }
    else if (o.codeClass === 'none' || o.codeClass === 'eip7702-designator') { if (o.custodyEpoch !== null) f.push(`${at}: an EOA-class account named an epoch`); }
    else f.push(`${at}: code class ${String(o.codeClass)} — the account's class was not confirmed`);
}

/** The judge: an act's decision rests on a fresh revocation read and a fresh signature read of `digest` for `subject`. */
export function judgeActObservations(obs: unknown, want: { subject: string; digest: string; chainId: number; now: number }): { ok: boolean; failures: string[] } {
  const f: string[] = [];
  const list = Array.isArray(obs) ? (obs as ObservationLike[]) : [];
  if (!list.length) return { ok: false, failures: ['the decision carries no authority observation'] };
  for (const kind of ['revocation', 'signature']) if (!list.some((o) => o.kind === kind)) f.push(`no ${kind} read among the observations`);
  list.forEach((o, i) => judgeObservation(o, i, { ...want, digests: [want.digest] }, f));
  return { ok: f.length === 0, failures: f };
}

/**
 * The A2A door's judge (spec 450 M13 at the task door). ADMISSION: a revocation and a signature read of the GRANT's digest
 * and a signature read of the MESSAGE's digest; DISPATCH: a revocation read of the grant's digest made no earlier than the
 * admission's reads. Every read judged as an act's read.
 */
export function judgeDoorObservations(door: unknown, want: { subject: string; grantDigest: string; messageDigest: string; chainId: number; now: number }): { ok: boolean; failures: string[] } {
  const f: string[] = [];
  const d = (door ?? {}) as { admission?: unknown; dispatch?: unknown };
  const admission = Array.isArray(d.admission) ? (d.admission as ObservationLike[]) : [];
  const dispatch = Array.isArray(d.dispatch) ? (d.dispatch as ObservationLike[]) : [];
  if (!admission.length) f.push('the admission carries no authority observation');
  if (!dispatch.length) f.push('the dispatch carries no authority observation');
  const has = (list: ObservationLike[], kind: string, digest: string) => list.some((o) => o.kind === kind && String(o.digest ?? '').toLowerCase() === digest);
  if (admission.length && !has(admission, 'revocation', want.grantDigest)) f.push('admission: no revocation read of the grant');
  if (admission.length && !has(admission, 'signature', want.grantDigest)) f.push('admission: no signature read of the grant');
  if (admission.length && !has(admission, 'signature', want.messageDigest)) f.push('admission: no signature read of the message');
  if (dispatch.length && !has(dispatch, 'revocation', want.grantDigest)) f.push('dispatch: no revocation read of the grant before the act');
  const digests = [want.grantDigest, want.messageDigest];
  admission.forEach((o, i) => judgeObservation(o, i, { ...want, digests }, f));
  dispatch.forEach((o, i) => judgeObservation(o, admission.length + i, { ...want, digests: [want.grantDigest] }, f));
  const lastAdmission = Math.max(0, ...admission.map((o) => Number(o.observedAt) || 0));
  if (dispatch.some((o) => Number(o.observedAt) < lastAdmission)) f.push('dispatch: the revocation read is older than the admission — not a read made for the act');
  return { ok: f.length === 0, failures: f };
}

const { chainId: CHAIN, enforcers: E } = await gateChain(A2A);
const j = async (r: Response) => { const t = await r.text(); try { return JSON.parse(t) as Record<string, any>; } catch { return { _raw: t.slice(0, 200), _status: r.status } as Record<string, any>; } };
const signin = async (handle: string) => {
  const s = await j(await fetch(`${HOME}/connect/demo-signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle, client_id: 'demo-jp' }) }));
  if (typeof s.homeSession !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(String(s.agent))) { console.error(`✗ ${handle} could not sign in at ${HOME}`); process.exit(1); }
  return { session: s.homeSession as string, agent: String(s.agent).toLowerCase() as Address };
};
const me = await signin(fx.people.steward);
const to = (await signin(fx.people.member)).agent;
const csrfRes = await fetch(`${HOME}/a2a/auth/csrf`, { headers: { origin: HOME } });
const csrf = (await j(csrfRes)) as { token?: string };
const cookie = (csrfRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
const ask = async (body: Record<string, unknown>) => j(await fetch(`${HOME}/a2a/harness/ask`, { method: 'POST', headers: { 'content-type': 'application/json', origin: HOME, cookie, 'x-csrf-token': csrf.token ?? '' }, body: JSON.stringify({ session: me.session, addressee: me.agent, ...body }) }));

console.log(`runtime ${A2A} · chain ${CHAIN} · ${fx.people.steward} → ${fx.people.member} (a direct message, refused by design)`);
const first = await ask({ message: `send a message to ${to}: AIMS M13 gate`, plan: { steps: [{ toolId: 'messaging.direct.send', args: { recipient: to, message: 'AIMS M13 gate' } }] } });
const rep = first.reply as { kind?: string; runRef?: string; requirement?: MandateRequirementV1; delegator?: Address; delegate?: Address } | undefined;
if (rep?.kind !== 'authority_required' || !rep.requirement || !rep.delegator || !rep.delegate) { console.error(`✗ expected the act to ask for a mandate, got ${rep?.kind ?? first.error ?? first._raw}`); process.exit(1); }
const caveats: Caveat[] = gateMandateCaveats(rep.requirement, E);   // exactly the plan the run checked
const salt = BigInt(toHex(crypto.getRandomValues(new Uint8Array(16))));
const junk: Delegation = { delegator: rep.delegator, delegate: rep.delegate, authority: ROOT_AUTHORITY, caveats, salt, signature: `0x${'11'.repeat(65)}` as Hex };
const digest = hashDelegation(junk, CHAIN, E.delegationManager).toLowerCase();
const r = await ask({ runRef: rep.runRef ?? first.runRef, presented: { ...junk, salt: salt.toString() } });
const out = r.reply as { kind?: string; error?: string; receipts?: Array<{ toolId?: string; status?: string; authority?: { presentedRef?: string; decision?: { decision?: string; reasons?: Array<{ code?: string }>; evidence?: { observations?: unknown[] } } } }> } | undefined;
const rc = (out?.receipts ?? []).find((x) => x.toolId === 'messaging.direct.send');
const fail: string[] = [];
console.log(`  the act: ${out?.kind} — ${out?.error ?? ''}`);
if (out?.kind === 'done' || rc?.status === 'executed') fail.push('a mandate with a junk signature was ACTED on');
if (rc?.authority?.decision?.decision !== 'deny') fail.push(`the receipt's decision is ${rc?.authority?.decision?.decision ?? 'absent'}, expected deny`);
if (String(rc?.authority?.presentedRef ?? '').toLowerCase() !== digest) fail.push('the receipt does not name the presented mandate');
const obs = rc?.authority?.decision?.evidence?.observations;
const want = { subject: me.agent, digest, chainId: CHAIN, now: Date.now() };
const v = judgeActObservations(obs, want);
for (const o of (Array.isArray(obs) ? obs : []) as ObservationLike[]) console.log(`    ${String(o.kind)}: block ${String(o.blockNumber)} · ${String(o.source)} · ${String(o.derivation)} · class ${String(o.codeClass)} · custody epoch ${String(o.custodyEpoch)} · notAfter−observedAt ${Number(o.notAfter) - Number(o.observedAt)} ms`);
console.log(`  M13 act observation: ${v.ok ? '✓ fresh chain reads, keyed by custody' : v.failures.map((x) => `✗ ${x}`).join('\n  ')}`);
if (!v.ok) fail.push('the act observation judge refused the live receipt');

// Twins: the same live receipt, each with one property of the observation taken away, must be refused.
const live = (Array.isArray(obs) ? obs : []) as ObservationLike[];
const twins: Array<[string, unknown]> = [
  ['observations removed', []],
  ['custody epoch stripped', live.map((o) => (o.codeClass === 'contract' ? { ...o, custodyEpoch: null } : { ...o, codeClass: null }))],
  ['block zeroed', live.map((o) => ({ ...o, blockNumber: '0', blockHash: `0x${'0'.repeat(64)}` }))],
  ['served from a cache', live.map((o) => ({ ...o, derivation: 'derived', notAfter: Number(o.observedAt) + 300_000 }))],
];
for (const [name, t] of twins) {
  const tv = judgeActObservations(t, want);
  console.log(`  twin (${name}): ${tv.ok ? '✗ PASSED — the judge does not bite' : '✓ refused'}`);
  if (tv.ok) fail.push(`twin "${name}" passed`);
}
// ── 2. THE A2A TASK DOOR ─────────────────────────────────────────────────────────────────────────────────────────────
const DOOR_KEY = 'urn:ap-home:a2a-door:authority-observations:v1';
const { d: estate } = estateForRuntime(resolve(new URL('..', import.meta.url).pathname), A2A);
// The edge the estate's Home is told to use (estate-shape deriveVars DEMO_EDGE_URL), at the steward's name.
const endpoint = process.env.A2A_ENDPOINT ?? `${(estate.hosts?.edge ?? `https://edge.${estate.zone}`).replace(/\/+$/, '')}/api/a2a/${nameOf(fx.people.steward)}`;
const personaSign = async (digest: Hex): Promise<Hex> => {
  const b = await j(await fetch(`${HOME}/connect/persona-sign`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${me.session}` }, body: JSON.stringify({ digest }) }));
  if (typeof b.signature !== 'string') { console.error(`✗ persona-sign refused: ${JSON.stringify(b).slice(0, 200)}`); process.exit(1); }
  return b.signature as Hex;
};
console.log(`\nA2A task door ${endpoint} · ${fx.people.steward} → her own agent, one delegated echo task`);
const nowSec = Math.floor(Date.now() / 1000);
const grant: Delegation = {
  delegator: me.agent, delegate: me.agent, authority: ROOT_AUTHORITY, salt: BigInt(toHex(crypto.getRandomValues(new Uint8Array(16)))), signature: '0x',
  caveats: buildA2aGrantCaveats({ recipientAgentSA: me.agent, skill: 'echo', enforcers: { allowedTargets: E.allowedTargets, allowedMethods: E.allowedMethods, timestamp: E.timestamp }, window: { validAfter: 0, validUntil: nowSec + 600 } }),
};
const grantDigest = hashDelegation(grant, CHAIN, E.delegationManager).toLowerCase();
grant.signature = await personaSign(grantDigest as Hex);
const input = { gate: 'verify-aims-authority-observation', at: new Date().toISOString() };
const bodyHash = keccak256(toBytes(JSON.stringify(input))); // the door's body hash (a2a-task-do hashBody)
const messageId = toHex(crypto.getRandomValues(new Uint8Array(32)));
const envelope = { messageId, sender: me.agent, skill: 'echo', bodyHash, createdAt: nowSec, recipient: me.agent, chainId: CHAIN, bodyRef: { owner: me.agent, recordType: 'pending' } };
const messageDigest = hashA2aMessage(envelope as never).toLowerCase();
const messageSig = await personaSign(messageDigest as Hex);
const doorCall = async (id: number, method: string, params: unknown) => j(await fetch(endpoint, {
  method: 'POST', headers: { 'content-type': 'application/json', 'a2a-version': '1.0', authorization: `Bearer ${me.session}` },
  body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
}));
const sent = await doorCall(1, 'SendMessage', { message: withDelegatedTask({ messageId, role: 'ROLE_USER', parts: [delegatedInputPart(input)] } as never, {
  delegation: { ...grant, salt: grant.salt.toString() } as never, requester: me.agent, skill: 'echo', sender: me.agent,
  bodyHash, bodyRef: envelope.bodyRef, signature: messageSig, createdAt: nowSec, recipient: me.agent, chainId: CHAIN,
} as never) });
const doorTask = (sent.result as { task?: { id?: string; status?: { state?: string } } } | undefined)?.task;
console.log(`  SendMessage → ${doorTask ? `${doorTask.id} ${doorTask.status?.state}` : JSON.stringify(sent.error ?? sent).slice(0, 200)}`);
let doorObs: unknown;
if (!doorTask?.id) fail.push('the door did not admit the steward\'s own echo task');
else {
  // The alarm dispatches it; poll the task (a party's read) until it is terminal.
  let state = doorTask.status?.state ?? '';
  for (let i = 0; i < 30 && !/COMPLETED|FAILED|REJECTED|AUTH_REQUIRED|CANCELED/.test(state); i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const got = await doorCall(2 + i, 'GetTask', { id: doorTask.id });
    const t = got.result as { status?: { state?: string }; metadata?: Record<string, unknown> } | undefined;
    state = t?.status?.state ?? state;
    doorObs = t?.metadata?.[DOOR_KEY];
  }
  console.log(`  the task: ${state}`);
  if (!/COMPLETED/.test(state)) fail.push(`the echo task ended ${state || 'unread'}, not completed`);
}
const dv = judgeDoorObservations(doorObs, { subject: me.agent, grantDigest, messageDigest, chainId: CHAIN, now: Date.now() });
const door = (doorObs ?? {}) as { admission?: ObservationLike[]; dispatch?: ObservationLike[] };
for (const [phase, list] of [['admission', door.admission ?? []], ['dispatch', door.dispatch ?? []]] as const) {
  for (const o of list) console.log(`    ${phase} ${String(o.kind)} of ${String(o.digest).toLowerCase() === grantDigest ? 'the grant' : 'the message'}: block ${String(o.block ?? o.blockNumber)} · ${String(o.source)} · ${String(o.derivation)} · class ${String(o.codeClass)} · custody epoch ${String(o.custodyEpoch)}`);
}
console.log(`  M13 door observation: ${dv.ok ? '✓ admission and dispatch rest on fresh chain reads, keyed by custody' : dv.failures.map((x) => `✗ ${x}`).join('\n  ')}`);
if (!dv.ok) fail.push('the door observation judge refused the live task');
const strip = (f: (o: ObservationLike) => ObservationLike) => ({ admission: (door.admission ?? []).map(f), dispatch: (door.dispatch ?? []).map(f) });
const doorTwins: Array<[string, unknown]> = [
  ['observations removed', {}],
  ['dispatch read removed', { admission: door.admission ?? [] }],
  ['custody epoch stripped', strip((o) => (o.codeClass === 'contract' ? { ...o, custodyEpoch: null } : { ...o, codeClass: null }))],
  ['block zeroed', strip((o) => ({ ...o, block: '0', blockNumber: '0', blockHash: `0x${'0'.repeat(64)}` }))],
  ['served from a cache', strip((o) => ({ ...o, derivation: 'derived', notAfter: Number(o.observedAt) + 300_000 }))],
];
for (const [name, t] of doorTwins) {
  const tv = judgeDoorObservations(t, { subject: me.agent, grantDigest, messageDigest, chainId: CHAIN, now: Date.now() });
  console.log(`  door twin (${name}): ${tv.ok ? '✗ PASSED — the judge does not bite' : '✓ refused'}`);
  if (tv.ok) fail.push(`door twin "${name}" passed`);
}

if (fail.length) { for (const x of fail) console.error(`  ✗ ${x}`); console.error('✗ verify-aims-authority-observation'); process.exit(1); }
console.log('✓ verify-aims-authority-observation');
