/**
 * Spec 397 §11.1 — a PERSON's two verbs over a Home MCP's registrations, for a host that registers ITSELF (Meta Muse's
 * custom connector, any MCP host with dynamic registration): she lists them and allows one for scope `act` — FOR
 * HERSELF — with her own Home session. No operator secret exists; her allowance reaches nobody else.
 *
 *   npx tsx scripts/home-mcp-act-client.mts list                 # every registration: id · name · redirect · when · act (for her)
 *   npx tsx scripts/home-mcp-act-client.mts allow <client_id>    # let this registration request scope `act` for her
 *   npx tsx scripts/home-mcp-act-client.mts deny  <client_id>    # take hers back
 *
 * Her session: a demo person signed in at the Home (`HANDLE`, default the fixture's steward; a development estate's
 * demo sign-in). A real person does the same from her own browser session. The session is never printed. The Worker
 * comes from HOME_MCP_URL (default: the fixture's). After `allow`, the host re-authorizes with scope `ask act` and she
 * signs the act consent at her Home.
 */
import { HOME, HOME_MCP, fixture as fx } from './fixture.mts';

const j = async (r: Response) => { const t = await r.text(); try { return JSON.parse(t); } catch { return { _raw: t.slice(0, 300), _status: r.status }; } };
const [verb, id] = process.argv.slice(2);
if (!(verb === 'list' || ((verb === 'allow' || verb === 'deny') && id))) {
  console.error('usage: home-mcp-act-client.mts list | allow <client_id> | deny <client_id>   (HANDLE=<demo person>)');
  process.exit(2);
}
const si = await j(await fetch(`${HOME}/connect/demo-signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle: fx.people.steward, client_id: 'demo-web' }) }));
if (typeof si.homeSession !== 'string' || !si.homeSession) { console.error(`demo sign-in of ${fx.people.steward} returned no Home session: ${si.error ?? si._status ?? 'no error given'}`); process.exit(1); }
const H = { authorization: `Bearer ${si.homeSession}`, 'content-type': 'application/json' };

if (verb === 'list') {
  const b = await j(await fetch(`${HOME_MCP}/oauth/clients`, { headers: H }));
  if (!b.ok) { console.error(JSON.stringify(b)); process.exit(1); }
  console.log(`as ${fx.people.steward} (${b.you}):`);
  for (const c of b.clients as Array<{ client_id: string; client_name: string | null; redirect_uris: string[]; created_at: string; act: boolean }>) {
    console.log(`${c.act ? 'ACT ' : '    '}${c.client_id}  ${c.client_name ?? '(unnamed)'}  ${c.redirect_uris.join(' ')}  ${c.created_at}`);
  }
} else {
  const b = await j(await fetch(`${HOME_MCP}/oauth/clients/${encodeURIComponent(id!)}/act`, { method: 'POST', headers: H, body: JSON.stringify({ allow: verb === 'allow' }) }));
  if (!b.ok) { console.error(JSON.stringify(b)); process.exit(1); }
  console.log(`${b.client.client_id} (${b.client.client_name ?? 'unnamed'}): act for ${fx.people.steward} ${b.client.act ? 'ALLOWED — it may now authorize with scope "ask act" for her' : 'denied'}`);
}
