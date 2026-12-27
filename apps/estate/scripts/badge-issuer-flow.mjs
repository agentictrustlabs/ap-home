// Draws the badge-issuer picture for /architecture/papers/myorgwallet-badge-issuer. The SVG in assets/architecture/ is this
// script's output:
//   node scripts/badge-issuer-flow.mjs assets/architecture/badge-issuer-flow.svg
// The PNG beside it (the link preview) is that SVG rendered at 2x in a browser.
// A sequence picture: one column per agent or endpoint, a message per arrow, and a numbered circle on the arrow that starts each
// step. The circles' centres are repeated in src/architecture.ts (`at`).
import { C, I, picture } from './picture-kit.mjs';
const W = 1460, H = 1340;
const { out, esc, arrow, note, head, finish } = picture(W, H);
const A2A = '#60a5fa', MCP = '#fbbf24', BROWSER = '#34d399', STORE = '#a78bfa', BACK = '#8b95b5';

// ── frame and titles
out.push(`<rect width="${W}" height="${H}" rx="22" fill="${C.bg}"/>`);
out.push(`<text x="40" y="52" class="h">How MyOrgWallet issues a Secretary of State badge</text>`);
out.push(`<text x="40" y="78" class="s" text-anchor="start">An app asks. The registry answers. The steward approves at Home. The MyOrgWallet workspace checks again, signs, and the badge lands with the Organization Agent.</text>`);

// ── the participants: one column each
const P = {
  app: { x: 110, color: '#64748b', icon: 'app', name: 'Salt Exchange', host: 'or the MyOrgWallet app', kind: 'APP' },
  home: { x: 330, color: '#22c55e', icon: 'home', name: 'Home', host: 'faithnet.me', kind: 'BROWSER + API' },
  vault: { x: 545, color: STORE, icon: 'agent', name: 'Organization Agent', host: 'richcanvasllc.org · its vault', kind: 'ORG AGENT · HOLDER' },
  agent: { x: 790, color: A2A, icon: 'agent', name: 'MyOrgWallet workspace', host: 'myorgwallet-a2a.faithnet.ai', kind: 'A2A AGENT · ISSUER' },
  sos: { x: 1060, color: MCP, icon: 'plug', name: 'SOS Lookup MCP', host: 'sos-lookup-mcp.faithnet.ai', kind: 'MCP SERVER' },
  src: { x: 1320, color: '#f472b6', icon: 'books', name: 'Registries', host: 'Colorado · IRS · GLEIF', kind: 'PUBLIC DATA' },
};
const TOPY = 150, LIFE0 = 262, LIFE1 = 1190;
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
band(272, 590, 'FIND AND DRAFT · ANY TIME, NOTHING SIGNED');
band(602, 742, 'APPROVE · THE STEWARD, AT HOME');
band(754, 1002, 'ISSUE · THE WORKSPACE CHECKS AGAIN, THEN SIGNS');
band(1014, 1182, 'STORE · THE ORGANIZATION AGENT HOLDS THE BADGE');

// ── a message: an arrow between two columns with its words above it; a numbered circle starts a step
const steps = [];
const msg = (from, to, y, label, o = {}) => {
  const a = P[from].x, b = P[to].x, dir = Math.sign(b - a);
  arrow(`M${a + dir * 8} ${y}H${b - dir * 10}`, { color: o.color, dash: o.dash });
  const mid = (a + b) / 2;
  note(mid + (o.n ? dir * 14 : 0), y - 9, [label], { cls: o.dash ? 's' : 't', color: o.dash ? undefined : o.color });
  if (o.sub) note(mid + (o.n ? dir * 14 : 0), y + 19, [o.sub], {});
  if (o.n) {
    const cx = a + dir * 30;
    out.push(`<circle cx="${cx}" cy="${y}" r="13" fill="${C.bg}" stroke="${o.color}" stroke-width="2.2"/><text x="${cx}" y="${y + 4}" text-anchor="middle" class="k">${o.n}</text>`);
    steps.push([o.n, cx, y]);
  }
};
// work a participant does by itself: a small box on its lifeline
const self = (who, y, lines, color) => {
  const x = P[who].x, w = 236, h = 18 + lines.length * 16;
  out.push(`<rect x="${x - w / 2}" y="${y - 14}" width="${w}" height="${h}" rx="10" fill="${C.bg}" stroke="${color}" stroke-width="1.6"/>`);
  note(x, y + 2, lines, {});
};

// 1 · find
msg('app', 'agent', 324, 'SendMessage · myorgwallet.org.search', { color: A2A, n: 1, sub: '{ name: "Richcanvas" } with the Home id_token' });
msg('agent', 'sos', 366, 'tools/call · organization.search', { color: MCP });
msg('sos', 'src', 406, 'D1 copy, or live open data', { color: MCP, sub: 'IRS EO list · GLEIF LEI' });
msg('agent', 'app', 446, 'candidates: state ID, status, EIN, LEI, evidence', { color: BACK, dash: true });
// 2 · draft
msg('app', 'agent', 494, 'SendMessage · myorgwallet.org.registration-draft', { color: A2A, n: 2, sub: '{ ref: "RA000599:20251524605" }' });
msg('agent', 'sos', 524, 'organization.resolve', { color: MCP });
msg('agent', 'app', 566, 'draft: StateRegistration claims and statement', { color: BACK, dash: true });

// 3 · approve
msg('app', 'home', 650, 'popup · issue intent', { color: BROWSER, n: 3, sub: 'StateRegistration, claims, holderOrg' });
self('home', 700, ['the steward reads the claims', 'and signs the approval'], BROWSER);

// 4 · issue, 5 · check again, 6 · sign
msg('home', 'agent', 800, 'SendMessage · myorgwallet.credential.issue', { color: A2A, n: 4, sub: '{ approval, signature, holder key }' });
msg('agent', 'sos', 852, 'organization.resolve, again', { color: MCP, n: 5 });
msg('sos', 'agent', 890, 'same record, or 409: it changed', { color: BACK, dash: true });
self('agent', 930, ['signs an SD-JWT credential with', 'the workspace issuing key'], A2A);
steps.push([6, P.agent.x - 132, 934]);
out.push(`<circle cx="${P.agent.x - 132}" cy="934" r="13" fill="${C.bg}" stroke="${A2A}" stroke-width="2.2"/><text x="${P.agent.x - 132}" y="938" text-anchor="middle" class="k">6</text>`);
msg('agent', 'home', 980, '{ sdJwt, issuer binding }', { color: BACK, dash: true });

// 7 · store, 8 · receipt
msg('home', 'vault', 1062, 'content.put', { color: STORE, n: 7, sub: 'credential → org agent vault' });
msg('vault', 'home', 1118, 'landed', { color: BACK, dash: true });
msg('home', 'app', 1160, 'receipt { hash }', { color: BROWSER, n: 8 });

// ── legend
const LX = 40, LY = 1236;
const key = (i, color, dash, text) => {
  const x = LX + (i % 3) * 360, y = LY + Math.floor(i / 3) * 28;
  out.push(`<path d="M${x} ${y}h44" stroke="${color}" stroke-width="2"${dash ? ' stroke-dasharray="6 6"' : ''} marker-end="url(#${head(color)})"/><text x="${x + 58}" y="${y + 4}" class="s" text-anchor="start">${esc(text)}</text>`);
};
key(0, A2A, false, 'A2A message (JSON-RPC SendMessage)');
key(1, MCP, false, 'MCP tool call, or the registry read behind it');
key(2, BROWSER, false, 'the browser: a popup, and its answer');
key(3, STORE, false, "a write to the Organization Agent's vault");
key(4, BACK, true, 'a reply');
note(W - 40, H - 26, ['faithnet.estate/architecture/papers'], { anchor: 'end' });

finish(process.argv[2],
  'How MyOrgWallet issues a Secretary of State badge: an app, Home, the MyOrgWallet workspace, the SOS Lookup MCP, the registries and the Organization Agent',
  'A sequence picture with six columns: the app (Salt Exchange, or the MyOrgWallet app), Home at faithnet.me, the Organization Agent that holds the badge, the MyOrgWallet workspace agent, the SOS Lookup MCP server, and the public registries. 1: the app sends the A2A message myorgwallet.org.search to the workspace, which calls the SOS Lookup MCP tool organization.search; the MCP reads its copy of Colorado open data or the live data, the IRS exempt-organization list and GLEIF, and the candidates return. 2: the app asks for a registration draft; the workspace calls organization.resolve. 3: the app opens Home in a popup with the issue intent; the steward reads the claims and signs the approval. 4: Home sends the A2A message myorgwallet.credential.issue with the approval and signature. 5: the workspace calls organization.resolve again and refuses with 409 if the record changed. 6: the workspace signs an SD-JWT credential with its issuing key and returns it with its issuer binding. 7: Home writes the credential and its delivery receipt to the Organization Agent\'s vault (a personal badge goes to the person\'s agent). 8: Home returns a receipt with the credential\'s hash to the app.');
console.log(JSON.stringify(steps));
