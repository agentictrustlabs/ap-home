/**
 * THE GATE FIXTURE — the roster a live gate runs against, as DATA (spec 392 / spec 399 §5.5).
 *
 * Every verify script proves a property of the runtime ("a canceled run is kept and marked canceled — never failed");
 * none of them is about alice. But 65 of 72 were written with Faithnet's roster in their text, so the ap-home estate —
 * mara, theo, priya, jonas, naomi, samuel, no Missio Nexus — could never run them green. This module is the one place
 * a gate reads WHO plays each role; the roles are the gate's vocabulary and the names are the deployment's.
 *
 *   import { fixture as fx, HOME, skipUnless } from './fixture.mts';
 *   const si = await signIn(fx.people.steward);   // 'alice' on Faithnet, 'mara' on the estate
 *
 * Resolution, in order: Faithnet's defaults (below) ← `FIXTURE_JSON` (a path to a JSON file with the same shape; the
 * ledger's `fixture` names it and the runner exports it) ← the environment knobs the scripts already honoured
 * (`HOME_URL`, `A2A_URL`, `HOME_MCP_URL`, `HANDLE`). A role a deployment does not hold is `null` in its file, and a gate
 * that needs it says `⊘ skipped: …` and exits 0 — the runner shows it WAITING, never green (`skipUnless`).
 * A file whose `home` is ANOTHER deployment's is laid over `foreignBase`, never over Faithnet's roster: what it does
 * not name is null or missing (fail closed). `scripts/provision-gate-fixture.mts` writes such a file for an estate.
 *
 * The fixture names agents; it holds no key and grants nothing — the demo personas sign through the Home's own
 * persona-sign, exactly as the gates always did.
 */
import { existsSync, readFileSync } from 'node:fs';

export interface GateFixtureV1 {
  /** The Home the gates run against (HOME_URL). */
  home: string;
  /** The agent runtime (A2A_URL) and the Home MCP (HOME_MCP_URL) of the same deployment. */
  a2a: string;
  homeMcp: string;
  /** The vault's resource-server id every grant the Home issues names (`VAULT_SERVER_ID`). */
  vaultServerId: string;
  people: {
    /** The asker in most gates: stewards `org`, custodies `treasuries.own`. */
    steward: string;
    /** A member of `org` who is not its steward. */
    member: string;
    /** A second member — the approver in the decision gates. */
    member2: string;
    /** Someone with NO standing at `org`. */
    outsider: string;
    /** The person whose treasury is `treasuries.payee` (their sign-in revokes the grant in verify-grant-revocation). */
    payeeOwner: string;
    /** Someone the steward may invite to `org` through the one-prompt path — their typed name is `<handle>.me`. */
    invitee: string;
  };
  /** The organization the steward stewards; `agent` is optional — resolved from the steward's own links by name. */
  org: { name: string; handle: string; agent?: string };
  /** Where the steward asks for a team to be chartered (a workspace or organization they steward) — the run gates' addressee. */
  workspace: { handle: string; agent?: string };
  /** A SECOND organization the steward stewards, for the routed (hop) gates. */
  peerOrg: { handle: string; agent?: string } | null;
  treasuries: {
    /** The steward's own treasury (the payer in a standing instruction) and another of theirs (the spoken twin). */
    own: string;
    ownOther: string;
    /** A treasury custodied by `people.payeeOwner` — the payee in every parked payment. */
    payee: string;
  };
  /** A service agent the steward's playbook hands payments to (the handoff gates). */
  specialist: { handle: string; agent?: string } | null;
  /** A ministry in the PUBLIC registry with a content-catalog playbook (the Home-MCP discovery gates). */
  ministry: { name: string; svc: string; org: string } | null;
  /** A team the steward stewards (under `org`), for the one-prompt invitation gate. */
  team: { handle: string; agent?: string } | null;
  /** A second team under `org` whose name shares a word with `team`'s — so the word names two agents, neither the room. */
  team2: { handle: string; agent?: string } | null;
  /** Words TWO of the steward's org-class agents answer to (neither the room) — the confirmation-memory gates need a "which one?". */
  ambiguousWords: string[];
  /** An agent the steward stewards whose playbook declares a SCHEDULE row (the routine gates pause and resume it). */
  routineAgent: { handle: string; playbook: string } | null;
  /** The skills registry the playbooks are read from (the `~/skills` deployment). */
  skillsRegistry: string;
  /** A person's NAME by handle, where it is not `<handle>.me`. On a town rooted at AP Commons names are global, so a demo
   *  person claims one of their own (the e2e claim test makes `maya<random>.me`); Faithnet's are `<handle>.me`. */
  names?: Record<string, string>;
  /** An outside ACP runtime as a member (spec 400 W1): its `.svc` (chartered by the steward) and the workspace it joined. */
  acpRuntime: { member: string; workspace: string } | null;
  /** Spec 400 W1c — a runtime member whose host is a Container the Worker WAKES (joined once by hand with
   *  `ap runtime join … --wake container --days 30`, its record + key as the Worker's secrets); null = no Container. */
  containerRuntime: { member: string; workspace: string } | null;
  /** Spec 400 W3/W4 — a GitHub repository `org` holds a connector for (the Worker secret AP_CONNECTOR_GITHUB_TOKEN_<ORG>); null = no forge. */
  forge: { repo: string; /** B2 — a PRIVATE repository the connector can read (the archive path); absent ⇒ the B2 leg is skipped. */ privateRepo?: string } | null;
  /** The deployment's hosts the runtime member speaks to: the standard surface (edge) and the runtime. */
  edge: string;
  /** Names that resolve NOWHERE — the twins that must be refused by name. */
  absent: { org: string; svc: string };
  /** Spec 413 — the public tier's retrieval reader, reached through the registry's read-only pass-through (`/kb/query`, `/kb/retrieve`; the reader itself has no public hostname, audit P9-3); null = no index. Its only writer, the indexer, has no public hostname either (its workers.dev host was retired 2026-12-02); its one-minute watcher projects changes, so no script calls it. */
  publicKb: { discovery: string } | null;
}

/**
 * FAITHNET'S ROSTER AFTER THE GENERATION-4 RESET (spec 445, 2026-11-11). The reset re-chartered every agent: the
 * pre-reset names (`alice3.treasury`, `nathan.treasury`, `globalchurch.org`, `alicefield.workspace`, `runtime-c3s0.svc`,
 * `ligonier.svc`, `goose-1.svc`, the two Thompson teams, `playwright-demo.team`) resolve NOWHERE now (checked against
 * `/connect/name-info` 2026-12-02). Each role below names what exists TODAY; a role faithnet no longer holds is `null` —
 * the gate that needs it says `⊘ skipped` (the runner shows it WAITING, never green) until `provision-estate-fixtures.mts`
 * charters it again. A person-treasury that carries no registered name is named by its ADDRESS (a payer/payee may be either).
 */
export const FAITHNET_FIXTURE: GateFixtureV1 = {
  home: 'https://www.faithnet.me',
  a2a: 'https://a2a.faithnet.io',
  homeMcp: 'https://home-mcp.faithnet.io',
  vaultServerId: 'demo-mcp',
  people: { steward: 'alice', member: 'bob', member2: 'carol', outsider: 'dave', payeeOwner: 'nathan', invitee: 'david' },
  org: { name: 'missio-nexus.org', handle: 'missio-nexus.org', agent: '0xc8fdea2005dc965894c024a24868a9c12ed1760f' },
  workspace: { handle: 'northern-colorado-field.workspace', agent: '0x4F654b59c87502b2f0b5c60Aef705A2cFa8b97e9' },
  peerOrg: { handle: 'globalchurch-network.org', agent: '0x451BbB7Cc3d5Cf01BD8e242794fe667d94a4E40d' },
  // alice's marked primary payer (alice-dues-fund.treasury) and her other treasury (unnamed — its address); nathan's person-treasury (unnamed — its address)
  treasuries: { own: 'alice-dues-fund.treasury', ownOther: '0x3165c8b2dd731bcea936be8156ff87871a9ed7ec', payee: '0x6a3c09a67e2f3e2e10e8f9e7ce7d740469658129' },
  specialist: null,   // runtime-c3s0.svc was not re-chartered; no service agent of alice's takes her payments
  ministry: { name: 'Ligonier', svc: 'ligonier-ministries.svc', org: 'ligonier-ministries.org' },
  team: { handle: 'somali-corridor-team.team', agent: '0xC75cC51eBF70ceD43bf444D0f5D64428c6D47D26' },
  team2: null,        // the Thompson teams were not re-chartered
  ambiguousWords: ['sunday canasta', 'canasta'],
  routineAgent: null, // playwright-demo.team was not re-chartered
  skillsRegistry: 'https://skills-a2a-production.richardpedersen3.workers.dev',
  acpRuntime: null,   // goose-1.svc / goose-2.svc were outside runtimes joined by hand; none is joined since the reset
  containerRuntime: null,
  forge: { repo: 'agentictrustlabs/ap-forge-sandbox', privateRepo: 'agentictrustlabs/ap-forge-private' },
  edge: 'https://edge.faithnet.io',
  absent: { org: 'nobody-here-zz.org', svc: 'nobody-here-zz.svc' },
  publicKb: { discovery: 'https://discovery-a2a.faithnet.io' },
};

/**
 * ANOTHER DEPLOYMENT'S FILE STARTS FROM NOTHING OF FAITHNET'S (fail closed). A file whose `home` is not Faithnet's names
 * a deployment on another chain: Faithnet's agents, treasuries, organization and workspace are not accounts there, and a
 * payment to one is refused for the wrong reason ("… is not an account on eip155:3437649"). Such a file is laid over
 * this base, where every agent-bearing role is null (an object role) or missing (a person, a treasury): a gate that
 * needs one the file does not name skips by name (`skipUnless`) or fails plainly, and never reaches a Faithnet address.
 * Only what is no deployment's own carries over: the vault server id the Homes share by default, the skills registry
 * (a public service, not an agent), and the names that resolve nowhere.
 */
export function foreignBase(home: string): GateFixtureV1 {
  return {
    home, a2a: '', homeMcp: '', edge: '',
    vaultServerId: FAITHNET_FIXTURE.vaultServerId,
    people: {} as GateFixtureV1['people'],
    org: null as unknown as GateFixtureV1['org'],
    workspace: null as unknown as GateFixtureV1['workspace'],
    peerOrg: null,
    treasuries: {} as GateFixtureV1['treasuries'],
    specialist: null, ministry: null, team: null, team2: null,
    ambiguousWords: [],
    routineAgent: null,
    skillsRegistry: FAITHNET_FIXTURE.skillsRegistry,
    acpRuntime: null, containerRuntime: null, forge: null,
    absent: { ...FAITHNET_FIXTURE.absent },
    publicKb: null,
  };
}

const origin = (u: string): string => u.trim().replace(/\/+$/, '').toLowerCase();
/** Faithnet's Home answers at both hosts; a file naming either is about Faithnet. */
const FAITHNET_HOMES = new Set([origin(FAITHNET_FIXTURE.home), 'https://faithnet.me']);

/** The file's blocks REPLACE the base — an organization named without an address must not inherit another's address;
 *  the string maps (`people`, `treasuries`, `absent`) merge per key so a file may name only what differs. The base is
 *  Faithnet's roster only for a file about Faithnet (no `home`, or Faithnet's); any other starts from `foreignBase`. */
const PER_KEY = new Set(['people', 'treasuries', 'absent']);
export function mergeFixture(file: Record<string, unknown>, faithnet: GateFixtureV1 = FAITHNET_FIXTURE): GateFixtureV1 {
  const home = file.home;
  const base = home === undefined || (typeof home === 'string' && (FAITHNET_HOMES.has(origin(home)) || origin(home) === origin(faithnet.home))) ? faithnet : foreignBase(String(home));
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(file)) {
    if (k.startsWith('$')) continue;
    out[k] = PER_KEY.has(k) && v && typeof v === 'object' ? { ...(base as unknown as Record<string, Record<string, string>>)[k], ...(v as Record<string, string>) } : v;
  }
  return out as unknown as GateFixtureV1;
}

function load(): GateFixtureV1 {
  let fx = FAITHNET_FIXTURE;
  const path = process.env.FIXTURE_JSON;
  if (path) {
    if (!existsSync(path)) { console.error(`✗ FIXTURE_JSON names ${path}, which does not exist`); process.exit(1); }
    fx = mergeFixture(JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>);
  }
  // the knobs the scripts always honoured, above the file
  if (process.env.HOME_URL) fx = { ...fx, home: process.env.HOME_URL };
  if (process.env.A2A_URL) fx = { ...fx, a2a: process.env.A2A_URL };
  if (process.env.HOME_MCP_URL) fx = { ...fx, homeMcp: process.env.HOME_MCP_URL };
  if (process.env.HANDLE) fx = { ...fx, people: { ...fx.people, steward: process.env.HANDLE } };
  return fx;
}

export const fixture: GateFixtureV1 = load();
export const HOME = fixture.home;
/** The name a person is addressed by: the fixture's `names[handle]`, else `<handle>.me`. */
export const nameOf = (handle: string): string => fixture.names?.[handle] ?? `${handle}.me`;
export const A2A = fixture.a2a;
export const HOME_MCP = fixture.homeMcp;

/** A regexp that matches the organization by its first word (`/missio/i`), or any of the members' handles. */
export const orgWord = (): RegExp => new RegExp(fixture.org.name.split(/\s+/)[0]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
export const memberWord = (): RegExp => new RegExp([fixture.people.member, fixture.people.member2, fixture.people.payeeOwner, 'member'].join('|'), 'i');

/** A gate that needs a role this deployment does not hold says so and exits 0 — SKIPPED, its own status, never a pass. */
export function skipUnless<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) { console.log(`⊘ skipped: the fixture holds no ${what} (${process.env.FIXTURE_JSON ?? 'Faithnet defaults'})`); process.exit(0); }
  return value;
}

/** The organization's address: the fixture's, or the one the steward's own links give that name. */
export async function resolveOrgAgent(token: string, org: { name?: string; handle?: string; agent?: string } = fixture.org): Promise<string> {
  if (org.agent) return org.agent.toLowerCase();
  const r = await fetch(`${HOME}/connect/related-orgs?surface=any`, { headers: { authorization: `Bearer ${token}` } });
  const orgs = ((await r.json()) as { orgs?: Array<{ orgAgent: string; orgName?: string }> }).orgs ?? [];
  // a link's orgName is the display name when the organization has one, else its typed name
  const hit = orgs.find((o) => [org.name, org.handle].some((n) => n && (o.orgName ?? '').toLowerCase() === n.toLowerCase()));
  if (!hit) { console.error(`✗ ${org.name ?? org.handle} is not among the steward's organizations at ${HOME}`); process.exit(1); }
  return hit.orgAgent.toLowerCase();
}
