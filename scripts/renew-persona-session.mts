/**
 * RENEW A DEMO PERSONA'S SIGNING SESSION — the one documented call for tools and gates (spec 448 follow-up, 2026-12-02).
 *
 * A person's agent reads her own records only under a DEL-001 session leaf she signed, and a person's leaf lives 12 h.
 * A browser Home open renews it (`session.tsx` → `activateInteractionsIfNeeded`); a tool that only ever calls
 * `/connect/demo-signin` never did, so 12 h after the persona's last browser visit her agent answered every private read
 * `session_leaf_required` (alice, 2026-12-02: "You have no treasury to be paying from").
 *
 * The Home's `/connect/demo-signin` now renews it itself for the persona's own agent (its `sessionLeaf` field says what
 * happened) — once a Home carrying that change is deployed. Until then, and for any estate whose Home predates it, this
 * script runs the same ceremony from outside: sign in as the persona, sign the interactions grant + a fresh leaf with the
 * persona's key (`/connect/persona-sign`), and store them through the Home's `/a2a` proxy. Same builder, same checks at
 * the runtime (ERC-1271 against her account). Demo personas only.
 *
 *   NEXT_PUBLIC_CHAIN_ID=34348 \
 *   NEXT_PUBLIC_INTERACTIONS_SERVICE_SA=0x… NEXT_PUBLIC_DELIVERY_SERVICE_SA=0x… \
 *   npx tsx scripts/renew-persona-session.mts --home https://www.faithnet.me --handle alice [--force]
 *
 * The two service agents are the estate's (faithnet: 0xae7abd2b…957c and 0x0af2455e…c57f — the values its Home build
 * carries). They are REQUIRED here: the Home module's compiled-in default is a generation-1 address.
 */
import type { Address, Hex } from 'viem';

const arg = (k: string): string | undefined => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const HOME = (arg('home') ?? process.env.HOME_URL ?? '').replace(/\/$/, '');
const handle = arg('handle');
const force = process.argv.includes('--force');
const withOrgs = process.argv.includes('--orgs');
if (!HOME || !handle) { console.error('usage: renew-persona-session.mts --home https://www.<estate> --handle <persona> [--force]'); process.exit(2); }
if (!/^0x[0-9a-fA-F]{40}$/.test(process.env.NEXT_PUBLIC_INTERACTIONS_SERVICE_SA ?? '')) { console.error('NEXT_PUBLIC_INTERACTIONS_SERVICE_SA (the estate\'s interactions service agent) is required — there is no safe default'); process.exit(2); }
if (!process.env.NEXT_PUBLIC_CHAIN_ID) { console.error('NEXT_PUBLIC_CHAIN_ID is required'); process.exit(2); }

const { renewPersonaSessionLeafIfLapsed } = await import('../apps/home/server/_lib/persona-session-leaf.ts');
const j = async (r: Response) => { const t = await r.text(); try { return JSON.parse(t) as Record<string, unknown>; } catch { return { _status: r.status, _raw: t.slice(0, 200) }; } };

const csrfRes = await fetch(`${HOME}/a2a/auth/csrf`, { headers: { origin: HOME } });
const csrf = (await j(csrfRes)) as { token?: string };
const H = { 'content-type': 'application/json', origin: HOME, cookie: (csrfRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '', 'x-csrf-token': csrf.token ?? '' };
const si = await j(await fetch(`${HOME}/connect/demo-signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle, client_id: 'demo-web' }) }));
const session = String(si.homeSession ?? '');
const agent = String(si.agent ?? '').toLowerCase() as Address;
if (!session || !/^0x[0-9a-f]{40}$/.test(agent)) { console.error(`demo-signin for ${handle} refused: ${String(si.error ?? si._raw ?? '')}`); process.exit(1); }
if (si.sessionLeaf) console.log(`the Home renewed it at sign-in: ${JSON.stringify(si.sessionLeaf)}`);

const out = await renewPersonaSessionLeafIfLapsed(agent, session, {
  call: async (op, body) => {
    if (force && op === 'status') return { status: 200, body: { granted: true, current: false, leafLive: false } };
    const r = await fetch(`${HOME}/a2a/interactions/${agent}/${op}`, { method: 'POST', headers: H, body: JSON.stringify(body) });
    return { status: r.status, body: await j(r) };
  },
  get: async (path) => (await j(await fetch(`${HOME}/a2a${path}`))) as { ok?: boolean; address?: string },
  signHash: async (digest: Hex) => {
    const b = await j(await fetch(`${HOME}/connect/persona-sign`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session}` }, body: JSON.stringify({ digest }) }));
    if (typeof b.signature !== 'string') throw new Error(`persona-sign refused: ${JSON.stringify(b).slice(0, 160)}`);
    return b.signature as Hex;
  },
});
const after = await j(await fetch(`${HOME}/a2a/interactions/${agent}/status`, { method: 'POST', headers: H, body: JSON.stringify({ session }) }));
console.log(`${handle} (${agent}): ${JSON.stringify(out)} · status now granted=${String(after.granted)} current=${String(after.current)} leafLive=${String(after.leafLive)}`);
if ('error' in out) process.exit(1);

// --orgs — the fixture's organization-class agents the steward custodies (org, workspace, peer org, teams). An organization
// agent has its OWN 12 h session leaf (`ORG_INTERACTIONS_SESSION_LEAF_TTL_SECONDS`), signed by its custodian, and its own
// playbook is read under it: with the leaf lapsed the runtime refuses every ask addressed to that agent
// `session_leaf_required` (verify-durable-run, 2026-12-03). The Home renews it when the steward opens that organization; a
// gate that only signs in never does. Same builder, kind 'org'; the persona signs as the org's custodian.
if (withOrgs) {
  const { fixture: fx, resolveOrgAgent } = await import('./fixture.mts');
  const { buildInteractionsGrantForScript } = await import('../apps/home/src/lib/delegation.ts');
  const roles = [fx.org, fx.workspace, fx.peerOrg, fx.team, fx.team2].filter(Boolean) as Array<{ name?: string; handle?: string; agent?: string }>;
  const seen = new Set<string>();
  let failed = false;
  // The persona who CUSTODIES an org signs for it (the steward often only holds a stewardship delegation: the field
  // workspace is custodied by nathan, not alice). One sign-in per roster handle, the Home's own custody probe decides.
  const sessions = new Map<string, string>([[handle, session]]);
  const sessionOf = async (h: string): Promise<string> => {
    if (!sessions.has(h)) { const r = await j(await fetch(`${HOME}/connect/demo-signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle: h, client_id: 'demo-web' }) })); sessions.set(h, String(r.homeSession ?? '')); }
    return sessions.get(h)!;
  };
  const custodian = async (org: string): Promise<{ h: string; token: string } | null> => {
    for (const h of [handle, ...new Set(Object.values(fx.people).filter((x): x is string => !!x && x !== handle))]) {
      const token = await sessionOf(h).catch(() => '');
      if (!token) continue;
      const r = await j(await fetch(`${HOME}/connect/custodies`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ account: org }) }));
      if (r.custodies === true) return { h, token };
    }
    return null;
  };
  for (const role of roles) {
    let org: string;
    try { org = await resolveOrgAgent(session, role); } catch { continue; }
    if (seen.has(org)) continue; seen.add(org);
    const callOrg = async (op: string, body: Record<string, unknown>) => { const r = await fetch(`${HOME}/a2a/interactions/${org}/${op}`, { method: 'POST', headers: H, body: JSON.stringify(body) }); return { status: r.status, body: await j(r) }; };
    const st = await callOrg('status', { session }).catch(() => null);
    const sb = (st?.body ?? {}) as { granted?: boolean; current?: boolean; leafLive?: boolean | null };
    if (!force && st && st.status < 400 && sb.granted && sb.current !== false && sb.leafLive !== false) { console.log(`org ${org}: current`); continue; }
    try {
      const who = await custodian(org);
      if (!who) throw new Error('no roster persona custodies it (its leaf can only be re-signed by its custodian)');
      const built = await buildInteractionsGrantForScript(org, async (digest: Hex) => {
        const b = await j(await fetch(`${HOME}/connect/persona-sign`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${who.token}` }, body: JSON.stringify({ digest }) }));
        if (typeof b.signature !== 'string') throw new Error(`persona-sign refused: ${JSON.stringify(b).slice(0, 160)}`);
        return b.signature as Hex;
      }, async (path) => (await j(await fetch(`${HOME}/a2a${path}`))) as { ok?: boolean; address?: string }, 'org');
      if (!built.sessionLeaf) throw new Error('the runtime published no interactions-session key');
      const put = await callOrg('grant', { session: who.token, delegation: built.grant, sessionLeaf: built.sessionLeaf });
      if (put.status >= 400 || put.body.ok !== true) throw new Error(String(put.body.error ?? `grant store refused (${put.status})`));
      console.log(`org ${org}: renewed (signed by ${who.h})`);
    } catch (e) { failed = true; console.log(`org ${org}: NOT renewed — ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`); }
  }
  if (failed) process.exit(1);
}
