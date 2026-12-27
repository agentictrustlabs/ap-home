// Draws the vetting-workflow picture for /architecture/papers/salt-exchange-vetting-workflow. The SVG in assets/architecture/ is
// this script's output:
//   node scripts/vetting-workflow-flow.mjs assets/architecture/vetting-workflow-flow.svg
// The PNG beside it (the link preview) is that SVG rendered at 2x in a browser.
// A sequence picture: one column per agent or endpoint, a message per arrow, and a numbered circle on the arrow that starts each
// step. The circles' centres are repeated in src/architecture.ts (`at`).
import { C, I, picture } from './picture-kit.mjs';
const W = 1460, H = 1400;
const { out, esc, arrow, note, head, finish } = picture(W, H);
const A2A = '#60a5fa', MCP = '#fbbf24', MSG = '#34d399', WORK = '#f472b6', STORE = '#a78bfa', BACK = '#8b95b5';

out.push(`<rect width="${W}" height="${H}" rx="22" fill="${C.bg}"/>`);
out.push(`<text x="40" y="52" class="h">How Salt Exchange vets an organization, with the work kept at Home</text>`);
out.push(`<text x="40" y="78" class="s" text-anchor="start">Salt Exchange states the outcome and records the decision. The Salt Exchange organization, at Home, governs who does the work. Each person’s own agent carries their messages.</text>`);

const P = {
  app: { x: 110, color: '#64748b', icon: 'app', name: 'Salt Exchange', host: 'two people, two browsers', kind: 'APP' },
  svc: { x: 350, color: A2A, icon: 'agent', name: 'Workspace endpoint', host: 'saltexchange-pilot.workspace', kind: 'A2A · PLAYBOOK' },
  mcp: { x: 580, color: MCP, icon: 'plug', name: 'Pilot MCP', host: 'claims, decisions, directory', kind: 'PRIVATE MCP SERVER' },
  gov: { x: 830, color: WORK, icon: 'home', name: 'Organization agent', host: 'saltexchange-pilot.org · its Work', kind: 'HOME · GOVERNS THE WORK' },
  agents: { x: 1080, color: MSG, icon: 'vault', name: 'Person agents', host: 'inboxes · the applicant’s vault', kind: 'HOME · EACH ONE’S OWN' },
  issuer: { x: 1320, color: STORE, icon: 'books', name: 'MyOrgWallet', host: 'badge issuer · the register', kind: 'A2A · ISSUER' },
};
const TOPY = 150, LIFE0 = 262, LIFE1 = 1262;
for (const p of Object.values(P)) {
  out.push(`<text x="${p.x}" y="${TOPY - 24}" text-anchor="middle" class="b" style="fill:${p.color}">${esc(p.kind)}</text>`);
  out.push(`<rect x="${p.x - 34}" y="${TOPY - 10}" width="68" height="68" rx="17" fill="${p.color}"/>`);
  out.push(`<g transform="translate(${p.x - 18},${TOPY + 6}) scale(1.5)" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${I[p.icon]}</g>`);
  out.push(`<text x="${p.x}" y="${TOPY + 84}" text-anchor="middle" class="n">${esc(p.name)}</text>`);
  out.push(`<text x="${p.x}" y="${TOPY + 102}" text-anchor="middle" class="s">${esc(p.host)}</text>`);
  out.push(`<path d="M${p.x} ${LIFE0}V${LIFE1}" stroke="${C.dash}" stroke-width="2" stroke-dasharray="4 7"/>`);
}
const band = (y0, y1, label) => {
  out.push(`<rect x="24" y="${y0}" width="${W - 48}" height="${y1 - y0}" rx="14" fill="${C.panel}" opacity=".55"/>`);
  out.push(`<text x="40" y="${y0 + 22}" text-anchor="start" class="b">${esc(label)}</text>`);
};
band(272, 452, 'ASK · THE ORGANIZATION’S REPRESENTATIVE');
band(464, 620, 'OPEN · THE WORK IS THE SALT EXCHANGE ORGANIZATION’S, KEPT AT HOME');
band(632, 1010, 'VET · A MEMBER WHO HOLDS THE VETTER ROLE');
band(1022, 1254, 'DECIDE · THE RECORD, AND THE OUTCOME');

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
const self = (who, y, lines, color) => {
  const x = P[who].x, w = 262, h = 18 + lines.length * 16;
  out.push(`<rect x="${x - w / 2}" y="${y - 14}" width="${w}" height="${h}" rx="10" fill="${C.bg}" stroke="${color}" stroke-width="1.6"/>`);
  note(x, y + 2, lines, {});
};

// 1 · the badge, 2 · the claim
msg('app', 'issuer', 322, 'myorgwallet.org.search · registration-draft', { color: A2A, n: 1, at: 700, sub: 'then the steward approves at Home, and the issuer signs' });
msg('issuer', 'agents', 368, 'the badge', { color: STORE, sub: 'kept in the applicant’s vault' });
msg('app', 'svc', 414, 'registrations.claim', { color: A2A, n: 2 });
msg('svc', 'mcp', 414, 'tools/call', { color: MCP, sub: 'receipt SX-…' });
// 3 · open the work
msg('svc', 'gov', 514, 'work.open', { color: WORK, n: 3, at: 610, sub: 'the outcome, and one step for the role vetter · as the representative' });
self('gov', 564, ['records the request, adopts it and', 'plans it as its own endeavor'], WORK);
// 4 · list, 5 · take, 6 · review, 7 · messages
msg('app', 'svc', 682, 'organizations.portal', { color: A2A, n: 4 });
msg('svc', 'gov', 682, 'work.list · org.membership.role', { color: WORK, at: 610, sub: 'what this person may take, and what they hold' });
msg('app', 'gov', 750, 'work.take', { color: WORK, n: 5, at: 470, sub: 'Home checks the vetter role and independence from the requester' });
msg('svc', 'mcp', 818, 'tools/call · homeHolds', { color: MCP, n: 6, sub: 'opens only to its holder' });
msg('app', 'issuer', 872, 'myorgwallet.org.vet', { color: A2A, at: 960, sub: 'the register and published attestations, scored' });
msg('app', 'agents', 942, 'messaging.send · inbox.get', { color: MSG, n: 7, at: 640, sub: 'as each person, through their own agent; Salt Exchange keeps no message' });
// 8 · validate, 9 · record, 10 · outcome
msg('app', 'issuer', 1072, 'myorgwallet.validation.issue', { color: A2A, n: 8, at: 700, sub: 'the vetter signs at Home; the validated credential goes to the applicant’s vault' });
msg('app', 'svc', 1134, 'registrations.validate', { color: A2A, n: 9 });
msg('svc', 'mcp', 1134, 'criteria, then tools/call', { color: MCP, sub: 'decision recorded · listed' });
msg('svc', 'gov', 1196, 'work.finish', { color: WORK, n: 10, at: 610, sub: 'evidence: the vault’s receipt · the outcome is met' });
msg('svc', 'app', 1236, 'validated and listed', { color: BACK, dash: true });

const LX = 40, LY = 1296;
const key = (i, color, dash, text) => {
  const x = LX + (i % 3) * 420, y = LY + Math.floor(i / 3) * 28;
  out.push(`<path d="M${x} ${y}h44" stroke="${color}" stroke-width="2"${dash ? ' stroke-dasharray="6 6"' : ''} marker-end="url(#${head(color)})"/><text x="${x + 58}" y="${y + 4}" class="s" text-anchor="start">${esc(text)}</text>`);
};
key(0, A2A, false, 'an A2A message: to the workspace, or to the issuer');
key(1, WORK, false, 'the organization’s work at Home: work.*');
key(2, MSG, false, 'a person’s own messages at Home');
key(3, MCP, false, 'MCP tool call to the pilot’s records');
key(4, STORE, false, 'a credential, to its holder’s vault');
key(5, BACK, true, 'a reply');
note(W - 40, H - 26, ['faithnet.estate/architecture/papers'], { anchor: 'end' });

finish(process.argv[2],
  'How Salt Exchange vets an organization: the app, the workspace endpoint, the pilot MCP, the Salt Exchange organization agent at Home, each person’s agent, and the MyOrgWallet issuer',
  'A sequence picture with six columns: the Salt Exchange app, the workspace A2A endpoint, the private pilot MCP, the Salt Exchange organization agent at Home that governs the work, the agents of the people and of the applicant organization at Home, and the MyOrgWallet badge issuer. 1: the representative finds the organization in the register and gets a state registration badge, kept in the organization’s vault. 2: the app sends registrations.claim to the endpoint, which records it in the pilot MCP. 3: the endpoint sends work.open to the organization agent with the outcome and one step for the vetter role. 4: a vetter opens the portal; the endpoint reads work.list and the membership role. 5: the vetter’s work.take is checked by Home for role and independence. 6: the endpoint tells the pilot MCP what the vetter holds, and the registration opens only to them; the app asks the issuer for an automated check. 7: the vetter and the representative write to each other through their own agents. 8: the vetter signs a validated registration credential at Home, issued by MyOrgWallet. 9: registrations.validate is checked against the playbook’s criteria and recorded. 10: the endpoint sends work.finish with the vault’s receipt, and the outcome is met.');
console.log(JSON.stringify(steps));
