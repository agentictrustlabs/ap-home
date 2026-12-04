/**
 * Spec 350 W3 — a run that stopped to ask a person outlives the tab it was asked in.
 *
 *   npx tsx scripts/verify-durable-run.mts        (from the repo root)
 *
 * The gate the spec names: kill the surface mid-run, resume from nothing but the runRef, and confirm the
 * mandate was RE-VERIFIED before anything executed. So each turn here is a fresh "browser": it keeps the
 * runRef and throws everything else away — no question, no mandate, no earlier answers — and the agent
 * finishes the ask from its own checkpoint.
 *
 * What a pass proves: the checkpoint carries INPUTS (question, mandate, answers) and never conclusions;
 * every turn re-plans and re-verifies (the receipts say so); a finished run leaves nothing behind; a run
 * belongs to the person who started it; and a different question may not ride an existing run's mandate.
 */
import { toHex, type Address, type Hex } from 'viem';
import { buildDigestBindingCaveat, capabilityHandler, hashDelegation, ROOT_AUTHORITY, type Caveat, type Delegation, type MandateRequirementV1 } from '@agenticprimitives/delegation';
import { fixture as fx, HOME, resolveOrgAgent } from './fixture.mts';

const CHAIN = 34348;
const E = {
  delegationManager: '0x3BBeCcC7a52E1CE04a3BF7E7404D3BCBF566C490', timestamp: '0x5A11D8ff4E5Ef341c66C98dFD2441b5858d8e293',
  allowedTargets: '0x8421F81d4F5f7f64F2e518d8b2a12ef4C1d11088', allowedMethods: '0x2d1C7730D29Ba8aEE1D02f59eF0BBE88b439560e',
  value: '0x147Bfc8736cC01566896442dac46499987C21E0d', digestBinding: '0x67A707EeAf1bCF0d529ee66E648fD15Dee8bB69E', payloadClasses: '0x5f0B610CB6000a49A4825992b474Fb126FDE98dB',
} as const;
const LABEL = `durable-${Date.now().toString(36).slice(-4)}`;

const j = async (r: Response) => { const t = await r.text(); try { return JSON.parse(t); } catch { return { _raw: t.slice(0, 300), _status: r.status }; } };
const signinAs = async (handle: string) => {
  const s = await j(await fetch(`${HOME}/connect/demo-signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle, client_id: 'demo-jp' }) }));
  if (!s.homeSession) throw new Error(`no session for ${handle}`);
  return s as { homeSession: string; agent: string };
};
const alice = await signinAs(fx.people.steward);
const WORKSPACE = (process.env.WORKSPACE ? process.env.WORKSPACE.toLowerCase() : await resolveOrgAgent(alice.homeSession, fx.workspace)) as Address;
const personas = await j(await fetch(`${HOME}/connect/demo-personas`));
const credential = { kind: 'eoa', address: (personas.personas as Array<{ sa: string; custodian: string }>).find((p) => p.sa.toLowerCase() === String(alice.agent).toLowerCase())!.custodian };
const sign = async (token: string, digest: Hex): Promise<Hex> => {
  const b = await j(await fetch(`${HOME}/connect/persona-sign`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ digest }) }));
  if (!b.signature) throw new Error(`persona-sign refused: ${JSON.stringify(b).slice(0, 200)}`);
  return b.signature;
};
const csrfRes = await fetch(`${HOME}/a2a/auth/csrf`, { headers: { origin: HOME } });
const csrf = (await j(csrfRes)) as { token?: string };
const cookie = (csrfRes.headers.get('set-cookie') ?? '').split(';')[0];
/** ONE turn from a browser that remembers nothing but what it is given. */
const post = async (body: unknown) =>
  j(await fetch(`${HOME}/a2a/harness/ask`, { method: 'POST', headers: { 'content-type': 'application/json', origin: HOME, cookie, 'x-csrf-token': csrf.token ?? '' }, body: JSON.stringify(body) }));

async function mintMandate(token: string, reply: { requirement: MandateRequirementV1; delegate: Address; delegator: Address }) {
  // Spec 448 rule 4 (audit H-4): the mandate binds the checked PLAN as well as the sentence (an intent-only mandate is
  // refused `plan-unbound`) — the same caveats the Home's `mandateCaveats` builds.
  const req = reply.requirement;
  const bind = (kind: 'intent' | 'projection' | 'offer' | 'plan', d: unknown): Caveat[] => (typeof d === 'string' && /^0x[0-9a-fA-F]{64}$/.test(d) ? [buildDigestBindingCaveat(E.digestBinding, kind, d as Hex, req.maxRedemptions)] : []);
  const caveats: Caveat[] = [...capabilityHandler.toCaveats(req, E as never), ...bind('intent', req.intentDigest), ...bind('projection', req.projectionDigest), ...bind('offer', req.offerDigest), ...bind('plan', req.planDigest)];
  const salt = BigInt(toHex(crypto.getRandomValues(new Uint8Array(16))));
  const d: Delegation = { delegator: reply.delegator, delegate: reply.delegate, authority: ROOT_AUTHORITY, caveats, salt, signature: '0x' };
  d.signature = await sign(token, hashDelegation(d, CHAIN, E.delegationManager));
  return { ...d, salt: salt.toString() };
}

const message = `create a team called ${LABEL}`;
console.log(`── "${message}" — every turn from a browser that kept ONLY the runRef ──`);

// Turn 1: the ask. Everything else about this run is now the agent's to remember.
let r = await post({ session: alice.homeSession, addressee: WORKSPACE, message });
console.log(`  1 ${r.reply?.kind}  resumable=${r.resumable}  runRef=${r.runRef}`);
if (r.reply?.kind !== 'authority_required' || !r.resumable) throw new Error(`expected a resumable authority request: ${JSON.stringify(r).slice(0, 400)}`);
const runRef: string = r.runRef;

// Turn 2: a NEW browser. It has the runRef and the mandate it just minted — no question, no history.
const wire = await mintMandate(alice.homeSession, r.reply);
r = await post({ session: alice.homeSession, addressee: WORKSPACE, runRef, presented: wire });
console.log(`  2 ${r.reply?.kind}${r.reply?.kind === 'prompt' ? `: "${r.reply.prompt.prompt.slice(0, 60)}"` : ''}`);
if (r.reply?.kind !== 'prompt') throw new Error(`expected a prompt from the checkpoint alone: ${JSON.stringify(r).slice(0, 400)}`);

// Spec 370 P1 — from here on the agent PLANS NOTHING: the checkpoint holds the admitted plan and the steps
// that completed, the loop replays those and attempts only what is still owed. The trace says so.
const plannedFrom = (reply: { plannerTrace?: { planner?: string } } | undefined) => reply?.plannerTrace?.planner ?? '(no trace)';
if (plannedFrom(r.reply) !== 'checkpoint') throw new Error(`turn 2 should plan from the checkpoint, not "${plannedFrom(r.reply)}"`);
console.log('    planned from: checkpoint (no second plan for one intent)');
// Turn 3: another new browser. Only the runRef and the credential answer.
r = await post({ session: alice.homeSession, addressee: WORKSPACE, runRef, supplied: [{ stepRef: r.reply.resumeToken, data: { custodian: credential } }] });
if (plannedFrom(r.reply) !== 'checkpoint') throw new Error(`turn 3 should plan from the checkpoint, not "${plannedFrom(r.reply)}"`);
console.log(`  3 ${r.reply?.kind}${r.reply?.kind === 'prompt' ? `: "${r.reply.prompt.prompt.slice(0, 60)}"` : ''}`);
if (r.reply?.kind !== 'prompt' || r.reply.prompt.kind !== 'signature') throw new Error(`expected the genesis signature prompt: ${JSON.stringify(r).slice(0, 400)}`);

// Turn 4: another new browser. The signature, and nothing else.
const p = r.reply.prompt as { digest: Hex; signer: string; payload: unknown };
r = await post({ session: alice.homeSession, addressee: WORKSPACE, runRef, supplied: [{ stepRef: (r.reply as { resumeToken: string }).resumeToken, signature: { digest: p.digest, signer: p.signer, signature: await sign(alice.homeSession, p.digest), payload: (p.payload as { userOp?: unknown }) } }] });
console.log(`  4 ${r.reply?.kind}  ${r.reply?.result?.name ?? r.reply?.error ?? ''}`);
if (r.reply?.kind !== 'done') throw new Error(`expected done: ${JSON.stringify(r).slice(0, 500)}`);

// The gate: the mandate was VERIFIED on the turn that executed, not carried over from an earlier one.
const acted = (r.reply.receipts as Array<Record<string, any>>).find((x) => x.status === 'executed' && x.risk !== 'informational');
console.log(`  receipt: ${acted?.toolId} ${acted?.status} decision=${acted?.authority?.decision?.decision} afterApproval=${acted?.authority?.afterApproval}`);
if (acted?.authority?.decision?.decision !== 'allow') throw new Error('the executing turn shows no verification — a resume must re-verify');
if (plannedFrom(r.reply) !== 'checkpoint') throw new Error(`the acting turn should plan from the checkpoint, not "${plannedFrom(r.reply)}"`);
console.log(`  ✓ ${r.reply.result.name} at ${r.reply.result.agent}`);

// A finished run leaves nothing behind: resuming it again is not a second team.
const after = await post({ session: alice.homeSession, addressee: WORKSPACE, runRef });
console.log(`  after: ${after.reply?.kind ?? after.error} — ${after.error ?? ''}`);
if (after.ok !== false) throw new Error('a finished run must not be resumable');

// A run belongs to the person who started it.
const bob = await signinAs(fx.people.member);
const r2 = await post({ session: alice.homeSession, addressee: WORKSPACE, message: `create a team called ${LABEL}-b` });
const stolen = await post({ session: bob.homeSession, addressee: WORKSPACE, runRef: r2.runRef });
console.log(`  someone else's run: ${stolen.error ?? stolen.reply?.kind}`);
if (!/belongs to someone else/.test(String(stolen.error))) throw new Error("another person resumed a run that was not theirs");

// A different question may not ride an existing run's mandate.
const swapped = await post({ session: alice.homeSession, addressee: WORKSPACE, runRef: r2.runRef, message: 'pay someone instead' });
console.log(`  changed question: ${swapped.error}`);
if (!/different question/.test(String(swapped.error))) throw new Error('a run accepted a different question');

console.log('\n✓ W3 + 370 P1: the run is the agent\'s to remember — resumed from the runRef alone, planned once, completed steps replayed, re-verified on the turn that acted, gone when finished, and nobody else\'s to pick up.');
