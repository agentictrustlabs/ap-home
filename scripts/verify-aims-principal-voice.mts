// LIVE GATE verify-aims-principal-voice — AIMS M9 (spec 450 §3: "a principal's answer binds only from a host-verified voice
// to a bound digest"; draft-ietf-wimse-aims-01 §10.8: a local UI confirmation alone is never sufficient authorization).
//
//   [HOME_URL=… A2A_URL=… FIXTURE_JSON=…] npx tsx scripts/verify-aims-principal-voice.mts
//
// The answer a run parks for is a SIGNATURE over a digest the runtime computed and named in its prompt (here: the genesis
// of a team the steward charters under her own account, the plan SUPPLIED so no model chooses the step). Three runs:
//   • twin A — her own signature over ANOTHER digest, presented as the answer: refused, the run ends, nothing deployed;
//   • twin B — ANOTHER person's signature (the outsider, persona-signed) over the bound digest: refused, nothing deployed
//     (today the refusal is the account's own validateUserOp on chain: the runtime submits and the op reverts — the gate
//     says which verifier refused);
//   • proof  — her signature over the bound digest: the step runs and the team is chartered (the receipt is executed).
// And at the approval door (`/harness/approve`, no run is touched): whose approval it is comes from the Home session —
// her own approval reaches the run lookup, one naming another person is refused, a tampered session is refused.
// Writes: one team per green run (like verify-durable-run); twin A writes nothing; twin B's op reverts on chain.
import { toHex, type Address, type Hex } from 'viem';
import { hashDelegation, ROOT_AUTHORITY, type Delegation, type MandateRequirementV1 } from '@agenticprimitives/delegation';
import { fixture as fx, HOME, A2A } from './fixture.mts';
import { gateChain } from './lib/gate-chain.mts';
import { gateMandateCaveats } from './lib/mandate-caveats.mts';

const { chainId: CHAIN, enforcers: E } = await gateChain(A2A);
type J = Record<string, any>;
const j = async (r: Response): Promise<J> => { const t = await r.text(); try { return JSON.parse(t); } catch { return { _raw: t.slice(0, 300), _status: r.status }; } };
const signinAs = async (handle: string) => {
  const s = await j(await fetch(`${HOME}/connect/demo-signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle, client_id: 'demo-jp' }) }));
  if (typeof s.homeSession !== 'string') throw new Error(`no session for ${handle}`);
  return s as { homeSession: string; agent: string };
};
const sign = async (token: string, digest: Hex): Promise<Hex> => {
  const b = await j(await fetch(`${HOME}/connect/persona-sign`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ digest }) }));
  if (!b.signature) throw new Error('persona-sign refused');
  return b.signature as Hex;
};
const csrfRes = await fetch(`${HOME}/a2a/auth/csrf`, { headers: { origin: HOME } });
const csrf = ((await j(csrfRes)) as { token?: string }).token ?? '';
const cookie = (csrfRes.headers.get('set-cookie') ?? '').split(';')[0];
const post = async (path: string, body: unknown): Promise<J & { _status: number }> => {
  const r = await fetch(`${HOME}/a2a${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: HOME, cookie, 'x-csrf-token': csrf }, body: JSON.stringify(body) });
  return { ...(await j(r)), _status: r.status };
};

const me = await signinAs(fx.people.steward);
const other = await signinAs(fx.people.outsider);
const ME = me.agent.toLowerCase() as Address;
const personas = ((await j(await fetch(`${HOME}/connect/demo-personas`))).personas ?? []) as Array<{ sa: string; custodian: string }>;
const custodian = personas.find((p) => p.sa.toLowerCase() === ME)?.custodian;
if (!custodian) throw new Error(`${fx.people.steward}'s custodian is not among ${HOME}'s demo personas`);
const fail: string[] = [];
console.log(`runtime ${A2A} · chain ${CHAIN} · principal ${fx.people.steward} (${ME})`);

/** One run up to the answer it parks for: the bound digest and the signer the runtime names. */
async function parkAtSignature(label: string): Promise<{ runRef: string; stepRef: string; digest: Hex; signer: string; payload: unknown }> {
  const plan = { steps: [{ toolId: 'organization.team.create', args: { parent: ME, label } }] };
  let r = await post('/harness/ask', { session: me.homeSession, addressee: ME, message: `create a team called ${label}`, plan });
  if (r.reply?.kind !== 'authority_required') throw new Error(`expected an authority request: ${JSON.stringify(r).slice(0, 300)}`);
  const runRef = String(r.runRef);
  const salt = BigInt(toHex(crypto.getRandomValues(new Uint8Array(16))));
  const d: Delegation = { delegator: r.reply.delegator, delegate: r.reply.delegate, authority: ROOT_AUTHORITY, caveats: gateMandateCaveats(r.reply.requirement as MandateRequirementV1, E), salt, signature: '0x' };
  d.signature = await sign(me.homeSession, hashDelegation(d, CHAIN, E.delegationManager));
  r = await post('/harness/ask', { session: me.homeSession, addressee: ME, runRef, presented: { ...d, salt: salt.toString() } });
  if (r.reply?.kind === 'prompt' && r.reply.prompt?.kind === 'data') {
    r = await post('/harness/ask', { session: me.homeSession, addressee: ME, runRef, supplied: [{ stepRef: r.reply.resumeToken, data: { custodian: { kind: 'eoa', address: custodian } } }] });
  }
  const p = r.reply?.prompt;
  if (r.reply?.kind !== 'prompt' || p?.kind !== 'signature' || !/^0x[0-9a-f]{64}$/i.test(String(p.digest))) throw new Error(`expected a signature prompt naming a digest: ${JSON.stringify(r).slice(0, 300)}`);
  return { runRef, stepRef: String(r.reply.resumeToken ?? p.stepRef), digest: p.digest as Hex, signer: String(p.signer), payload: p.payload };
}
const answer = (runRef: string, stepRef: string, s: { digest: Hex; signer: string; signature: Hex; payload: unknown }) =>
  post('/harness/ask', { session: me.homeSession, addressee: ME, runRef, supplied: [{ stepRef, signature: s }] });
const executed = (r: J) => ((r.reply?.receipts ?? []) as Array<{ toolId?: string; status?: string }>).some((x) => x.toolId === 'organization.team.create' && x.status === 'executed');
const tag = Date.now().toString(36).slice(-5);

// ── twin A: her voice, another digest ──
{
  const at = await parkAtSignature(`m9a-${tag}`);
  if (at.signer.toLowerCase() !== custodian.toLowerCase()) fail.push(`the prompt names ${at.signer}, not her custodian`);
  const elsewhere = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const r = await answer(at.runRef, at.stepRef, { digest: elsewhere, signer: at.signer, signature: await sign(me.homeSession, elsewhere), payload: at.payload });
  console.log(`  twin A (her signature over another digest): ${r.reply?.kind ?? r.error} — ${String(r.reply?.error ?? r.error ?? '').slice(0, 140)}`);
  if (r.reply?.kind === 'done' || executed(r)) fail.push('an answer over another digest was bound');
  else if (r.reply?.kind === 'prompt' && r.reply.prompt?.digest?.toLowerCase() === at.digest.toLowerCase()) await post('/harness/cancel', { session: me.homeSession, addressee: ME, runRef: at.runRef });
}
// ── twin B: the bound digest, another person's voice ──
{
  const at = await parkAtSignature(`m9b-${tag}`);
  const r = await answer(at.runRef, at.stepRef, { digest: at.digest, signer: at.signer, signature: await sign(other.homeSession, at.digest), payload: at.payload });
  const why = String(r.reply?.error ?? r.error ?? r.reply?.prompt?.prompt ?? '');
  // Which verifier refused: the runtime before submission, or the account's own validation on chain (the userOp reverts).
  const where = /bundler|reverted|handleOps/i.test(why) ? 'refused by the account on chain (submitted, reverted)' : 'refused before submission';
  console.log(`  twin B (${fx.people.outsider}'s signature over the bound digest): ${r.reply?.kind ?? r.error}, ${where} — ${why.slice(0, 160)}`);
  if (r.reply?.kind === 'done' || executed(r)) fail.push('another person\'s signature was bound as her answer');
  if (r.reply?.kind === 'prompt') await post('/harness/cancel', { session: me.homeSession, addressee: ME, runRef: at.runRef });
}
// ── proof: her voice, the bound digest ──
{
  const at = await parkAtSignature(`m9-${tag}`);
  const r = await answer(at.runRef, at.stepRef, { digest: at.digest, signer: at.signer, signature: await sign(me.homeSession, at.digest), payload: at.payload });
  console.log(`  proof (her signature over the bound digest ${at.digest.slice(0, 12)}…): ${r.reply?.kind} ${r.reply?.result?.name ?? r.reply?.result?.agent ?? r.reply?.error ?? ''}`);
  if (r.reply?.kind !== 'done' || !executed(r)) fail.push(`her own answer over the bound digest did not bind: ${JSON.stringify(r.reply ?? r).slice(0, 200)}`);
}
// ── the approval door: the voice is the session's ──
{
  const ap = (approver: string) => ({ approver, digest: `0x${'11'.repeat(32)}`, signature: `0x${'22'.repeat(65)}`, stepRef: 's0' });
  const runRef = `m9-none-${tag}`;   // no such run: nothing is loaded or written
  const own = await post('/harness/approve', { session: me.homeSession, addressee: ME, runRef, approval: ap(ME) });
  const theirs = await post('/harness/approve', { session: me.homeSession, addressee: ME, runRef, approval: ap(other.agent.toLowerCase()) });
  const [h, b, s] = me.homeSession.split('.');
  const forged = await post('/harness/approve', { session: `${h}.${b}.${(s ?? '').slice(0, -4)}AAAA`, addressee: ME, runRef, approval: ap(ME) });
  console.log(`  approve door: her own approval → ${own._status} (${own.error}); naming ${fx.people.outsider} → ${theirs._status} (${theirs.error}); tampered session → ${forged._status}`);
  if (own._status !== 404) fail.push(`her own approval did not reach the run lookup (${own._status})`);
  if (theirs._status !== 403) fail.push(`an approval naming another person was not refused at the door (${theirs._status})`);
  if (forged._status < 400 || forged._status === 404) fail.push(`a tampered session was not refused (${forged._status})`);
}
if (fail.length) { for (const f of fail) console.error(`  ✗ ${f}`); console.error('✗ verify-aims-principal-voice'); process.exit(1); }
console.log('✓ verify-aims-principal-voice');
