// Draws the workspace-playbook picture for /architecture/papers/workspace-playbook. The SVG in assets/architecture/ is this
// script's output:
//   node scripts/workspace-playbook-flow.mjs assets/architecture/workspace-playbook-flow.svg
// The PNG beside it (the link preview) is that SVG rendered at 2x in a browser.
// A sequence picture: one column per agent or endpoint, a message per arrow, and a numbered circle on the arrow that starts each
// step. The circles' centres are repeated in src/architecture.ts (`at`).
import { C, I, picture } from './picture-kit.mjs';
const W = 1460, H = 1420;
const { out, esc, arrow, note, head, finish } = picture(W, H);
const A2A = '#60a5fa', MCP = '#fbbf24', BROWSER = '#34d399', STORE = '#a78bfa', REG = '#f472b6', BACK = '#8b95b5';

// ── frame and titles
out.push(`<rect width="${W}" height="${H}" rx="22" fill="${C.bg}"/>`);
out.push(`<text x="40" y="52" class="h">How a playbook reaches a workspace vault, and how the harness reads it</text>`);
out.push(`<text x="40" y="78" class="s" text-anchor="start">The domain publishes. The steward approves at Home. The workspace agent writes its own vault. Every task, the endpoint reads the playbook back and checks it before the harness starts.</text>`);

// ── the participants: one column each
const P = {
  app: { x: 110, color: '#64748b', icon: 'app', name: 'Salt Exchange', host: 'setup, and the portals', kind: 'APP' },
  home: { x: 330, color: '#22c55e', icon: 'home', name: 'Home', host: 'faithnet.me', kind: 'BROWSER + API' },
  skills: { x: 560, color: REG, icon: 'books', name: 'Skills registry', host: 'domain saltexchange', kind: 'COMPILED PLAYBOOKS' },
  ws: { x: 800, color: STORE, icon: 'vault', name: 'Workspace agent', host: 'saltexchange-pilot.workspace · its vault', kind: 'AGENT RUNTIME · VAULT' },
  svc: { x: 1060, color: A2A, icon: 'agent', name: 'Workspace endpoint', host: 'saltexchange-a2a-faithnet', kind: 'A2A · AGENT HARNESS' },
  mcp: { x: 1320, color: MCP, icon: 'plug', name: 'Pilot MCP', host: 'saltexchange-vault-faithnet', kind: 'PRIVATE MCP SERVER' },
};
const TOPY = 150, LIFE0 = 262, LIFE1 = 1280;
for (const p of Object.values(P)) {
  out.push(`<text x="${p.x}" y="${TOPY - 24}" text-anchor="middle" class="b" style="fill:${p.color}">${esc(p.kind)}</text>`);
  out.push(`<rect x="${p.x - 34}" y="${TOPY - 10}" width="68" height="68" rx="17" fill="${p.color}"/>`);
  out.push(`<g transform="translate(${p.x - 18},${TOPY + 6}) scale(1.5)" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${I[p.icon]}</g>`);
  out.push(`<text x="${p.x}" y="${TOPY + 84}" text-anchor="middle" class="n">${esc(p.name)}</text>`);
  out.push(`<text x="${p.x}" y="${TOPY + 102}" text-anchor="middle" class="s">${esc(p.host)}</text>`);
  out.push(`<path d="M${p.x} ${LIFE0}V${LIFE1}" stroke="${C.dash}" stroke-width="2" stroke-dasharray="4 7"/>`);
}

// ── the phases: a quiet band behind each group of messages
const band = (y0, y1, label) => {
  out.push(`<rect x="24" y="${y0}" width="${W - 48}" height="${y1 - y0}" rx="14" fill="${C.panel}" opacity=".55"/>`);
  out.push(`<text x="40" y="${y0 + 22}" text-anchor="start" class="b">${esc(label)}</text>`);
};
band(272, 376, 'PUBLISH · THE DOMAIN OWNER, AHEAD OF TIME');
band(388, 868, 'APPROVE · THE STEWARD, ONCE, AT HOME');
band(880, 1272, 'RUN · EVERY TASK, BEFORE THE HARNESS STARTS');

// ── a message: an arrow between two columns with its words above it; a numbered circle starts a step
const steps = [];
const circle = (n, cx, y, color) => {
  out.push(`<circle cx="${cx}" cy="${y}" r="13" fill="${C.bg}" stroke="${color}" stroke-width="2.2"/><text x="${cx}" y="${y + 4}" text-anchor="middle" class="k">${n}</text>`);
  steps.push([n, cx, y]);
};
const msg = (from, to, y, label, o = {}) => {
  const a = P[from].x, b = P[to].x, dir = Math.sign(b - a);
  arrow(`M${a + dir * 8} ${y}H${b - dir * 10}`, { color: o.color, dash: o.dash });
  const mid = o.at ?? (a + b) / 2;
  note(mid + (o.n ? dir * 14 : 0), y - 9, [label], { cls: o.dash ? 's' : 't', color: o.dash ? undefined : o.color });
  if (o.sub) note(mid + (o.n ? dir * 14 : 0), y + 19, [o.sub], {});
  if (o.n) circle(o.n, a + dir * 30, y, o.color);
};
// work a participant does by itself: a small box on its lifeline
const self = (who, y, lines, color, n) => {
  const x = P[who].x, w = 252, h = 18 + lines.length * 16;
  out.push(`<rect x="${x - w / 2}" y="${y - 14}" width="${w}" height="${h}" rx="10" fill="${C.bg}" stroke="${color}" stroke-width="1.6"/>`);
  note(x, y + 2, lines, {});
  if (n) circle(n, x - w / 2 - 14, y + 4, color);
};

// 1 · publish
self('skills', 322, ['compiles the SKILL.md contracts into', 'the saltexchange-agent definition'], REG, 1);

// 2 · ask at Home, 3 · read the published playbook
msg('app', 'home', 440, 'workspace-playbook', { color: BROWSER, n: 2, at: 230, sub: 'grant_org: the workspace' });
msg('home', 'skills', 500, 'GET the definition', { color: REG, n: 3 });
msg('skills', 'home', 536, 'the definition and its digest', { color: BACK, dash: true });
self('home', 578, ['validates it, re-derives the digest;', 'the steward selects Approve'], BROWSER);
// 4 · the workspace agent writes its own vault
msg('home', 'ws', 664, 'channels.archetypeAssignment.put', { color: STORE, n: 4, sub: 'the steward’s Home session, to the agent’s own runtime' });
self('ws', 716, ['checks self or steward, audits,', 'writes archetype.assignment'], STORE);
msg('ws', 'home', 772, 'read back: the same digest', { color: BACK, dash: true });
// 5 · tell the endpoint
msg('home', 'svc', 812, 'POST /admin/playbook', { color: A2A, n: 5, at: 930, sub: 'the endpoint reads the vault itself, then approves the digest' });
msg('home', 'app', 852, 'back to setup', { color: BROWSER });

// 6 · a task arrives, 7 · read and check the playbook
msg('app', 'svc', 932, 'SendMessage · a capability, or metadata.ask', { color: A2A, n: 6, sub: 'the member’s Home id_token as bearer' });
msg('svc', 'ws', 990, 'workspacePlaybook.read', { color: STORE, n: 7, at: 918, sub: 'pinned digests · through Home' });
msg('ws', 'svc', 1046, 'the assignment, only if its digest is pinned', { color: BACK, dash: true });
self('svc', 1082, ['loadPlaybook: validate, re-hash,', 'approved digest or refuse'], A2A);
// 8 · the harness turn, 9 · the tools
self('svc', 1152, ['runTurn: the playbook narrowed to', 'the member’s role; a model plans'], A2A, 8);
msg('svc', 'mcp', 1222, 'tools/call', { color: MCP, n: 9, sub: 'organizations.portal, as the caller' });
msg('svc', 'app', 1256, 'the answer, or a change to confirm', { color: BACK, dash: true });

// ── legend
const LX = 40, LY = 1316;
const key = (i, color, dash, text) => {
  const x = LX + (i % 3) * 400, y = LY + Math.floor(i / 3) * 28;
  out.push(`<path d="M${x} ${y}h44" stroke="${color}" stroke-width="2"${dash ? ' stroke-dasharray="6 6"' : ''} marker-end="url(#${head(color)})"/><text x="${x + 58}" y="${y + 4}" class="s" text-anchor="start">${esc(text)}</text>`);
};
key(0, A2A, false, 'a message to the workspace endpoint');
key(1, STORE, false, 'the workspace agent’s vault: a write, or a read');
key(2, BROWSER, false, 'the browser: a redirect to Home, and its return');
key(3, REG, false, 'the Skills registry');
key(4, MCP, false, 'MCP tool call');
key(5, BACK, true, 'a reply');
note(W - 40, H - 26, ['faithnet.estate/architecture/papers'], { anchor: 'end' });

finish(process.argv[2],
  'How a playbook reaches a workspace vault and how the agent harness reads it: Salt Exchange, Home, the Skills registry, the workspace agent, the workspace endpoint and the pilot MCP',
  'A sequence picture with six columns: the Salt Exchange app, Home at faithnet.me, the Skills registry, the workspace agent with its vault, the workspace A2A endpoint that runs the agent harness, and the private pilot MCP server. 1: the Skills registry compiles the domain’s SKILL.md contracts into the saltexchange-agent definition. 2: the app redirects the steward to Home with the workspace-playbook template and the workspace as grant_org. 3: Home reads the definition from the registry, validates it and re-derives its digest, and the steward selects Approve. 4: Home sends channels.archetypeAssignment.put with the steward’s Home session to the workspace agent’s runtime, which checks the steward, audits and writes archetype.assignment to its own vault; Home reads it back. 5: Home posts to the endpoint’s /admin/playbook, the endpoint reads the vault itself and approves the digest, and Home returns the steward to setup. 6: later, a member’s app sends SendMessage to the endpoint. 7: the endpoint reads the assignment through Home with its approved digests, and loadPlaybook validates and re-hashes it. 8: runTurn narrows the playbook to the member’s role and a model plans. 9: the endpoint calls the pilot MCP’s tools as the caller and returns the answer.');
console.log(JSON.stringify(steps));
