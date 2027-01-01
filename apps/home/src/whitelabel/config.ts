// The active white-label config for this deployment: the FAITH vertical ("Impact"). This is
// the only place faith/vertical copy + the relying-app registry live for the central trust
// site (ADR-0021 — app level, never packages). The member-facing lexicon is documented in
// docs/portal-lexicon.md; this config is its single source of truth. Swapping verticals is a
// new config, not a code change.
import { A2A_DOMAIN, AGENT_NAME_PARENT, CONNECT_DOMAIN, HOME_MCP_ORIGIN, VAULT_SERVER_ID } from '../lib/domain';

import { studioWorkspaces } from './studio-workspaces';
import type { WhiteLabelConfig } from './schema';

/** `<NEXT_PUBLIC_TOWN_AGENT_ORIGIN>/connected`, when that is an https origin (http only for localhost). */
function ownTownPortal(): string[] {
  const raw = (process.env.NEXT_PUBLIC_TOWN_AGENT_ORIGIN || '').trim();
  if (!raw) return [];
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.hostname !== 'localhost') return [];
    if (u.pathname !== '/' || u.search || u.hash || u.username || u.password) return [];
    return [`${u.origin}/connected`];
  } catch { return []; }
}

/** The estate's brand, per deployment (NEXT_PUBLIC_BRAND_NAME): "Faithnet" on faithnet.me, "Hopenet" on the hopenet estate. */
const BRAND_NAME = process.env.NEXT_PUBLIC_BRAND_NAME || 'Faithnet';
/** What this estate calls the people it serves, wherever the Home names them (NEXT_PUBLIC_BRAND_COMMUNITY). */
const BRAND_COMMUNITY = process.env.NEXT_PUBLIC_BRAND_COMMUNITY || 'missional community';

/**
 * The relying origins a deployment adds to a client's registry, newest shape first.
 *
 * Home refuses to show a sign-in screen for a `redirect_uri` whose origin is not registered for
 * that client — the user sees "Request blocked". Gather27 is THREE websites since round-4 D14 (the
 * host surface, the public map, the operator console) and the registry took exactly one origin, so
 * signing in from ops or find was blocked while the host surface worked.
 *
 * `plural` is a comma-separated list; `singular` is the older one-value variable, kept as a
 * fallback so a deployment that has not been updated behaves exactly as it did. Neither set means
 * an EMPTY list, which is what keeps production's registry unchanged.
 */
export function extraOrigins(plural: string | undefined, singular: string | undefined): string[] {
  const raw = plural ?? singular ?? '';
  // Trim and drop empties: a trailing comma in a dashboard field must not register a blank origin.
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

/** Gather27's non-host surfaces are hostname LABELS on the same site — see `surfaceFor` in
 *  gather27-web/src/surface.ts, which reads exactly these. */
const GATHER_SURFACE_LABELS = ['ops', 'find'] as const;

/**
 * Every Gather27 surface origin a deployment implies, host surface first.
 *
 * D14 split Gather into three websites that are three labels on ONE site: the bare hostname is the
 * host surface, `ops.` the operator console, `find.` the public map. A deployment names its Gather
 * site once, and all three follow from it — naming one and being blocked on the other two is the
 * bug this closes, and it is not worth a second dashboard field that can drift out of step with the
 * first.
 *
 * Deriving siblings does not widen trust to anyone new: they are labels inside a DNS zone whoever
 * set the configured origin already controls. A deployment that names no Gather origin still gets
 * an empty list, which is what keeps the production broker's registry unchanged.
 *
 * Whichever surface is configured, the same three come out — the bare host is recovered first, so
 * setting the ops URL by mistake still registers all three in the right order.
 */
export function gatherSurfaceOrigins(plural: string | undefined, singular: string | undefined): string[] {
  const out: string[] = [];
  const add = (u: string) => { if (!out.includes(u)) out.push(u); };
  for (const entry of extraOrigins(plural, singular)) {
    let url: URL;
    try { url = new URL(entry); } catch { add(entry); continue; }
    const host = url.hostname.toLowerCase();
    // localhost and IPs address the three surfaces by PATH, not by subdomain, and have no sibling
    // hostnames to derive. workers.dev is a flat namespace — `ops.<name>.workers.dev` is not a
    // thing. Register what was given and derive nothing.
    if (host === 'localhost' || /^[0-9.]+$/.test(host) || host.endsWith('.workers.dev')) { add(url.origin + '/'); continue; }
    const bare = GATHER_SURFACE_LABELS.reduce((h, l) => (h.startsWith(l + '.') ? h.slice(l.length + 1) : h), host);
    // HOST surface first: several consumers take the first https URI as the app's canonical address.
    for (const h of [bare, ...GATHER_SURFACE_LABELS.map((l) => l + '.' + bare)]) {
      const d = new URL(url.toString());
      d.hostname = h;
      add(d.origin + '/');
    }
  }
  return out;
}

type CredentialMethod = WhiteLabelConfig['onboarding']['credentialMethods'][number];
const KNOWN_METHODS: readonly CredentialMethod[] = ['passkey', 'wallet', 'google', 'youversion', 'email', 'phone'];
/** The ways in a Home offers. `NEXT_PUBLIC_CREDENTIAL_METHODS=email` (comma-separated) replaces the default — an estate's
 *  Home whose Google client is not set up drops Google, since Google refuses a Home it has not been told about. Unknown
 *  entries are ignored; a value naming none falls back to the default. */
export function credentialMethods(raw: string | undefined, defaults: readonly CredentialMethod[]): CredentialMethod[] {
  const picked = (raw ?? '').split(',').map((m) => m.trim()).filter((m): m is CredentialMethod => (KNOWN_METHODS as readonly string[]).includes(m));
  return picked.length ? [...new Set(picked)] : [...defaults];
}

/** The footer links, from `NEXT_PUBLIC_FOOTER_LINKS` (a JSON array of `{label, href}`) or the defaults. A value
 *  that does not parse to such an array is refused loudly at build, never silently swapped for the defaults. */
export function footerLinks(raw: string | undefined, defaults: ReadonlyArray<{ label: string; href: string }>): ReadonlyArray<{ label: string; href: string }> {
  const v = (raw ?? '').trim();
  if (!v) return defaults;
  let parsed: unknown;
  try { parsed = JSON.parse(v); } catch { throw new Error('NEXT_PUBLIC_FOOTER_LINKS is not JSON'); }
  if (!Array.isArray(parsed) || !parsed.every((l) => l && typeof l === 'object' && typeof (l as { label?: unknown }).label === 'string' && typeof (l as { href?: unknown }).href === 'string' && /^https:\/\//.test((l as { href: string }).href))) {
    throw new Error('NEXT_PUBLIC_FOOTER_LINKS must be a JSON array of { label, href } with https hrefs');
  }
  return parsed as ReadonlyArray<{ label: string; href: string }>;
}

const faithImpact: WhiteLabelConfig = {
  id: 'faith-impact',
  brand: {
    // Deployment-configurable (NEXT_PUBLIC_BRAND_*) so the SAME code brands per estate — "Faithnet" on faithnet.me,
    // "Hopenet" on the hopenet estate (impact-agent.me) — without a code change. "Impact" is retired as a brand (2026-11-11).
    name: BRAND_NAME,
    community: BRAND_COMMUNITY,
    tagline: process.env.NEXT_PUBLIC_BRAND_TAGLINE || `Your home in the ${BRAND_COMMUNITY}`,
  },
  // Domains stay sourced from lib/domain.ts (the ADR-0021 single source of hostnames).
  domains: { connect: CONNECT_DOMAIN, a2a: A2A_DOMAIN, nameParent: AGENT_NAME_PARENT },
  // The footer cross-links (the substrate, the skills library, the studio that designs the ontologies).
  // Outbound only, and only to sites of ours: the SEO these carry runs both ways, and a Home never links
  // out to a stranger. `NEXT_PUBLIC_FOOTER_LINKS='[{"label":"…","href":"https://…"}]'` replaces the set.
  footer: {
    credit: process.env.NEXT_PUBLIC_FOOTER_CREDIT || 'Built on Agentic Primitives — authority for agents that the agent cannot exceed.',
    links: footerLinks(process.env.NEXT_PUBLIC_FOOTER_LINKS, [
      { label: 'Agentic Primitives', href: 'https://agenticprimitives.dev' },
      { label: 'Ontology & namespaces', href: 'https://agenticprimitives.dev/ontology' },
      { label: 'Developers', href: 'https://agenticprimitives.dev/developers' },
      { label: 'Skills library', href: 'https://skills.faithnet.io' },
      { label: 'Rich Canvas — ontology studio', href: 'https://richcanvas3.com' },
    ]),
  },
  onboarding: {
    // The ways in, in the order the front door offers them (2026-09-13: Google · email; wallet, passkey, phone
    // and YouVersion are OFF — a passkey cannot sign on faithchain, and the door stays two doors, both nameless).
    credentialMethods: credentialMethods(process.env.NEXT_PUBLIC_CREDENTIAL_METHODS, ['google', 'email']),
  },
  services: { devices: true, connectedApps: true },
  // The stewardship hub: what the member helps oversee / manage / protect from their home.
  manageableAgents: [
    { id: 'person', label: 'You', blurb: 'Your personal home — the you the community knows.', status: 'live' },
    { id: 'organization', label: 'Organizations', blurb: 'Ministries, churches, and teams you help oversee.', status: 'live', verb: 'oversee' },
    { id: 'treasury', label: 'Treasuries', blurb: 'Funds and giving you help manage.', status: 'live', verb: 'manage' },
    { id: 'data-source', label: 'Data sources', blurb: 'Records you help protect and share, with consent.', status: 'soon', verb: 'protect' },
  ],
  // Spec 445 §16 — verified to send a person back to this Home, 2026-11-05. commons-app runs its sign-out but does not
  // return, and most other apps have no /sso-logout live yet: both listed in the spec. Add an app here when it returns.
  frontChannelLogout: {
    // ONLY origins that ANSWER /sso-logout (clear their session, bounce to `return`). A listed origin that serves its
    // ordinary page instead strands the person mid-chain on that page — town.faithnet.io did exactly that on
    // 2026-11-11. Removed until they implement the route: town (ap-town), skills, coach (engage coach-web),
    // workbench. An app missing here keeps its own session after a Home sign-out; add it back the day
    // its /sso-logout exists.
    'https://www.faithnet.me': [
      'https://faithnet.estate/sso-logout',
      'https://heartcoach.faithnet.io/sso-logout',
      'https://gamenight.faithnet.io/sso-logout',
      'https://bible.faithnet.io/sso-logout',
      'https://field.faithnet.io/sso-logout',
      'https://church.faithnet.io/sso-logout',
      'https://reader.faithnet.io/sso-logout',
      'https://publishing.faithnet.io/sso-logout',
      'https://names.faithnet.io/sso-logout',   // ap-town naming implements it since 2026-11-11 (apps/naming/test/sso-logout.test.ts)
      'https://seed-reader.faithnet.io/sso-logout',
    ],
    // The other apps return only to Faithnet: a person signing out of these Homes was left at bible.faithnet.io (2026-12-29).
    'https://ap1.agenticprimitives.net': ['https://seed-reader.faithnet.io/sso-logout'],
    'https://ap3.agenticprimitives.net': ['https://seed-reader.faithnet.io/sso-logout'],
  },
  relyingApps: [
    ...(CONNECT_DOMAIN === 'ap3.agenticprimitives.net' ? [{
      client_id: 'saltexchange',
      name: 'Salt Exchange',
      remembered_consent: 'on',
      redirect_uris: ['https://saltexchange.faithnet.town/', 'https://saltexchange-web-ap3-estate.richardpedersen3.workers.dev/'],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login', 'org-create', 'workspace-create', 'workspace-member-invite', 'workspace-join', 'service-agent-wire', 'workspace-playbook'],
      home_api_bearer: ['related-orgs', 'channels', 'app-invite'],
      credentialReview: true,
      read_grant: { resources: ['vault:inbox.data', 'vault:message.body:dm:*'] },
      delegate: '0xe658548833651497fd0aebb08ca96c872ecb1739',
      serviceAgentConfig: { a2aBase: 'https://saltexchange-a2a-ap3-estate.richardpedersen3.workers.dev' },
      workspacePlaybookConfig: { context: 'saltexchange', archetype: 'saltexchange-agent' },
    }] satisfies WhiteLabelConfig['relyingApps'] : []),
    // create-estate — the FEDERATION's estate service (faithnet-estate-kit), in every Home. A person asks for an estate
    // there as who their own Home says they are; the service trusts the Homes the federation directory lists, so no one
    // Home is a gatekeeper for it. Sign-in only: it reads the id_token and never uses the delegation. Being built in, it
    // also replaces faithnet.me's member registration (a curated client is never shadowed).
    {
      client_id: 'create-estate',
      name: 'Create an estate',
      remembered_consent: 'on',
      redirect_uris: ['https://estates.agenticprimitives.foundation/auth/callback', 'https://createestate.faithnet.town/auth/callback'],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
    },
    // publish —a workspace generated by create-ap-workspace (publish, domain publish): publish-web-faithnet signs a person in,
    // publish-a2a-faithnet is the workspace agent's door (admits by /connect/related-orgs; refuses without an approved
    // playbook), its MCP holds the data and the playbook behind a service binding.
    // workspace-create charters <name>.org + <name>.workspace for the custodian; service-agent-wire authorizes the door's
    // key-vault key as the workspace's DELEGATE (never its identity).
    {
      client_id: 'publish',
      // The one Home route this app calls with its OWN id_token: the endpoint reads the caller's role to admit them.
      home_api_bearer: ['related-orgs'],
      remembered_consent: 'on',
      name: 'publish',
      // The second is `ap-studio connect` on the steward's own machine: the command-line setup signs in as this client.
      redirect_uris: ['https://publish-web-faithnet.richardpedersen3.workers.dev/', 'http://127.0.0.1:8794/'],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login', 'workspace-create', 'workspace-member-invite', 'workspace-join', 'service-agent-wire'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      serviceAgentConfig: { a2aBase: 'https://publish-a2a-faithnet.richardpedersen3.workers.dev' },
    },
    ...(CONNECT_DOMAIN === 'faithnet.me' ? [{
      client_id: 'saltexchange',
      name: 'Salt Exchange',
      remembered_consent: 'on',
      redirect_uris: ['https://saltexchange.faithnet.town/', 'https://saltexchange.faithnet.estate/', 'https://saltexchange-web-faithnet.richardpedersen3.workers.dev/'],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login', 'org-create', 'workspace-create', 'workspace-member-invite', 'workspace-join', 'service-agent-wire', 'workspace-playbook'],
      partnerProgram: { governor: '0x146295f679bc52b92ce26bfdcca23bbca8de68a8', workspace: '0x5e2c7f46e93e5f7fc4fbce977b6fa16fc8be400d', purpose: 'saltexchange:funded-organization' },
      // `org-badges`: its workspace agent answers a steward's question about their organization's badges. Read-only,
      // verified badges only; `badgesOnly` below still keeps it from importing or publishing what a vault holds.
      // `account-badge`: it asks for the badge for how the person signed in (a verified email, or Google); it can
      // start no other personal badge there.
      // `household-stewards` reads the workspace's stewards (the route's name is historical: it serves any agent).
      home_api_bearer: ['related-orgs', 'channels', 'app-invite', 'org-badges', 'account-badge', 'linkedin-badge', 'person-badges', 'household-stewards', 'name-search', 'friend-invite'],
      isolated_friend_invites: true,
      verified_treasuries: true,
      // MockUSDC is a test token on Faithchain. Only the person can approve funding their own
      // empty treasury. No paymentConfig, payment template, payee or spend mandate.
      new_member: {
        personal_treasury: true,
        currency: {
          asset: '0xAe86bE64FAeC447e58DE215787e400DaDDD0FC89',
          name: 'test USDC', plural: 'test USDC', decimals: 6,
          initial_amount: '200000000000', faucet: true, faucet_only_chain: 34348,
        },
      },
      // Its steward invites another person to steward the Salt Exchange workspace from the admin portal: the workspace's
      // custodian signs the grant on Home's approval page and the invited person accepts in their own Home.
      steward_invitations: true,
      // A vetter and the person who submitted an organization write to each other from a review, and every portal
      // has the person's own DMs. Salt Exchange reads them as Field does: under this grant, person → the interactions
      // service SA, revocable by the person alone at Home. It keeps no message; sending still needs the person's own
      // messaging approval for the recipient.
      read_grant: { resources: ['vault:inbox.data', 'vault:message.body:dm:*'] },
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      serviceAgentConfig: { a2aBase: 'https://saltexchange-a2a-faithnet.richardpedersen3.workers.dev' },
      // The playbook its steward approves for the workspace from Salt Exchange setup (`workspace-playbook`).
      workspacePlaybookConfig: { context: 'saltexchange', archetype: 'saltexchange-agent' },
      // An organization's steward asks for its badges from the organizations portal, and a vetter validates an
      // organization's registration from the vetter portal; either receipt returns to this page.
      walletRecordConfig: { returnPath: '/badge-return', badgesOnly: true },
    }] satisfies WhiteLabelConfig['relyingApps'] : []),
    ...(CONNECT_DOMAIN === 'faithnet.me' ? [{
      client_id: 'myorgwallet',
      name: 'MyOrgWallet',
      redirect_uris: ['https://myorgwallet.com/', 'https://myorgwallet.faithnet.ai/', 'http://localhost:4173/'],
      allowed_scopes: ['openid', 'profile', 'agent'],
      allowed_delegation_templates: ['site-login', 'org-create', 'workspace-create', 'service-agent-wire', 'peer-session'],
      home_api_bearer: ['governing-organizations', 'myorgwallet-admin', 'linkedin-badge', 'account-badge'],
      serviceAgentConfig: { a2aBase: 'https://myorgwallet-a2a.faithnet.ai' },
      walletRecordConfig: { returnPath: '/records' },
      setup_notice: 'MyOrgWallet uses your personal smart account and can show the organizations you belong to so you can choose your wallet.',
      delegate: '0xf79DD6A7B77d775f2FdF8b595abFD33a44BFE89A',
    }, {
      client_id: 'pacemesh',
      name: 'PaceMesh',
      redirect_uris: ['https://pacemesh.faithnet.io/auth/callback'],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
    }, {
      client_id: 'ap-studio', name: 'Agentic Primitives Studio', remembered_consent: 'on',
      redirect_uris: ['http://127.0.0.1:8794/'],
      allowed_scopes: ['openid', 'agent'], allowed_delegation_templates: ['site-login'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      home_api_bearer: ['governing-organizations'],
      setup_notice: 'Studio can show your organizations so you can choose a governor for a workspace draft.',
    }] satisfies WhiteLabelConfig['relyingApps'] : []),
    // coach-assist-ws — a workspace generated by create-ap-workspace (coach-assist-ws, domain pilot): coach-assist-ws-web-coach-assist signs a person in,
    // coach-assist-ws-a2a-coach-assist is the workspace agent's door (admits by /connect/related-orgs, reads its playbook through
    // archetypeAssignmentGet as that person, refuses without one), its MCP holds the data behind a service binding.
    // workspace-create charters <name>.org + <name>.workspace for the custodian; service-agent-wire authorizes the door's
    // key-vault key as the workspace's DELEGATE (never its identity).
    {
      client_id: 'coach-assist-ws',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['related-orgs', 'channels'],
      remembered_consent: 'on',
      name: 'coach-assist-ws',
      redirect_uris: ['https://coach-assist-ws-web-coach-assist.richardpedersen3.workers.dev/'],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login', 'workspace-create', 'workspace-member-invite', 'workspace-join', 'service-agent-wire'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      serviceAgentConfig: { a2aBase: 'https://coach-assist-ws-a2a-coach-assist.richardpedersen3.workers.dev' },
    },
    // ws-pilot2 — a workspace generated by create-ap-workspace (ws-pilot2, domain pilot): ws-pilot2-web-faithnet signs a person in,
    // ws-pilot2-a2a-faithnet is the workspace agent's door (admits by /connect/related-orgs, reads its playbook through
    // archetypeAssignmentGet as that person, refuses without one), its MCP holds the data behind a service binding.
    // workspace-create charters <name>.org + <name>.workspace for the custodian; service-agent-wire authorizes the door's
    // key-vault key as the workspace's DELEGATE (never its identity).
    {
      client_id: 'ws-pilot2',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['related-orgs', 'channels'],
      remembered_consent: 'on',
      name: 'ws-pilot2',
      redirect_uris: ['https://ws-pilot2-web-faithnet.richardpedersen3.workers.dev/'],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login', 'workspace-create', 'workspace-member-invite', 'workspace-join', 'service-agent-wire'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      serviceAgentConfig: { a2aBase: 'https://ws-pilot2-a2a-faithnet.richardpedersen3.workers.dev' },
    },
    // Church member portal (ap-church). The canonical church origin is first so a sign-in
    // or logout returns there. A site-login identifies the person; church record authority
    // is still checked by the church agent and vault, never inferred from this registration.
    {
      client_id: 'ap-church',
      remembered_consent: 'on',
      name: 'Church',
      redirect_uris: [
        'https://church.faithnet.io/',
        'https://ap-church-a2a-faithnet.richardpedersen3.workers.dev/',
        'http://localhost:5178/',
        'http://127.0.0.1:5178/',
      ],
      allowed_scopes: ['openid', 'profile'],
      allowed_delegation_templates: ['site-login', 'ask-as-me'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      ask_delegate: '0x1118623077cca9a36591e7c2fa3ac6cd8ed3aa91',
      ask_with_login: true,
      // Plain connect grants access to the member’s own church records, never an org vault.
      self_vault_grant: { server: VAULT_SERVER_ID, resources: ['vault:church.*'], ops: ['read', 'write', 'delete'], delegate: '0x1118623077cca9a36591e7c2fa3ac6cd8ed3aa91' },
      provisioning: { communityMessaging: false },
      standingGrant: 'with-self-vault',
    },
    // skills-app — the SKILL.md management app (agentictrustlabs/skills). Login-grade connect via the
    // Personal Home; no PII held by the broker. aud = client_id; the allowed origin is derived from
    // the exact-match redirect_uri (CN-1) by `src/lib/oidc-clients.ts`.
    //
    // `org-create` because a DOMAIN in that app is an ORGANIZATION in the member's own Home: it holds
    // the domain's skill folders (its library), its knowledge base (its vault) and the agent that runs
    // them. One org per domain, deployed by the member's own credential in a single consent — the app
    // cannot mint it, which is the point. Requests arrive name-deferred (empty `agent_name`) with
    // `org_base=<domain label>`, so they route through RecognizedEnroll's org-create leg.
    // Spec 397 — THE HOME MCP: Claude.ai's entrance to a person's own agent. A registered relying app like any
    // other (it never runs a credential ceremony of its own); the ONE template it may request is `ask-as-me`,
    // a delegation from the person to the Home MCP's key pinned to `harness.ask` — the right to put a question
    // to their agent as them, revocable on chain, and nothing more. `delegate` is that key (the Worker's
    // secret's address), the same shape as an agent's session wire.
    // Which Worker and which key are THIS deployment's: `HOME_MCP_ORIGIN` (src/lib/domain.ts — its origin, the same
    // one the front door prints as the connector URL) and `NEXT_PUBLIC_HOME_MCP_DELEGATE` (its key's address); unset
    // ⇒ faithnet's, the estate Ring 0 deploys.
    {
      client_id: 'home-mcp',
      name: 'Assistant via Home MCP',
      redirect_uris: [
        `${HOME_MCP_ORIGIN}/oauth/callback`,
        // The Worker's workers.dev host — the connector URL until 2026-09-21; a connection made under it still completes there.
        'https://home-mcp-faithnet.richardpedersen3.workers.dev/oauth/callback',
        'http://localhost:8797/oauth/callback',
      ],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['ask-as-me'],
      delegate: (process.env.NEXT_PUBLIC_HOME_MCP_DELEGATE || '0x2D16473370b654D75FCf9cC37649BBd86B9Aff70') as `0x${string}`,
    },
    // Spec 397 §11 — THE SAME WORKER AS AN ACT CLIENT. A second registration, not a second scope on the first: the
    // `home-mcp` client's allowed templates stay ask-as-me only, so nothing a dynamic registration (Claude's) can
    // request reaches this one. `delegate` is the Worker's ACT key (a second secret, never the ask key): every
    // standing wire of the set names it. `ask_delegate` is still the ask key — the ask-as-me wire that admits the
    // ask rides the same ceremony. A stolen ask key still cannot pay.
    {
      client_id: 'home-mcp-act',
      name: 'Assistant via Home MCP (acts you pre-authorized)',
      redirect_uris: [
        `${HOME_MCP_ORIGIN}/oauth/callback`,
        'https://home-mcp-faithnet.richardpedersen3.workers.dev/oauth/callback',
        'http://localhost:8797/oauth/callback',
      ],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['act-as-me'],
      delegate: (process.env.NEXT_PUBLIC_HOME_MCP_ACT_DELEGATE || '0x0eE38D01753149EE75f68f42FcBCA5eDb94B3434') as `0x${string}`,
      ask_delegate: (process.env.NEXT_PUBLIC_HOME_MCP_DELEGATE || '0x2D16473370b654D75FCf9cC37649BBd86B9Aff70') as `0x${string}`,
    },
    {
      // THE TOWN PORTAL (ap-town) — a relying app like any other, and deliberately the thinnest one here.
      //
      // It signs a person in so a question they put to an agent arrives AS THEM rather than as a stranger:
      // the portal relays the id_token to the agent's own A2A door, which resolves it to their Smart Agent
      // and decides from their standing. The portal holds no key, mints nothing and keeps the token in the
      // browser tab alone — the town grants nothing (ap-town spec 429 D2), and signing in here does not
      // change that. `site-login` is the ONLY template it may request, which is the template that asserts
      // who someone is and carries no authority to act for them.
      client_id: 'town-app',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['org-invite'],
      remembered_consent: 'on',
      name: 'The town',
      // EXACT MATCH (CN-1). The town's own host first; the workers.dev host is what a preview deploy serves.
      redirect_uris: [
        'https://town.faithnet.io/connected',
        // The town's own domain (faithnet.town) serves the same town agent; signing in from there was "Request blocked"
        // because its return address was not registered (2026-11-11).
        'https://faithnet.town/connected',
        'https://faithchain-town-agent.richardpedersen3.workers.dev/connected',
        'http://localhost:8792/connected',
        // THIS Home's own town, from its settings (the estate build writes it from the town's signed descriptor), so a
        // Home in a town built after this file was written accepts that town's portal without a code change. Still an
        // exact match: one address, `<town agent>/connected`, set by whoever deploys this Home.
        ...ownTownPortal(),
      ],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
    },
    {
      // THE ESTATE SITE (apps/estate, faithnet.estate) — the estate's own page, so a steward need not come here to
      // see how it is doing or what is waiting on them. Like the town portal it is a thin relying app: `site-login`
      // ONLY (who someone is, no authority to act), the token kept in the browser tab, and every call it relays
      // decided by the runtime from the session it is given. A signature is still made at the Home, with the passkey.
      client_id: 'estate-app',
      remembered_consent: 'on',
      name: 'The estate',
      redirect_uris: [
        'https://faithnet.estate/connected',
        'http://localhost:8797/connected',
      ],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
    },
    {
      // demo-terms — the smallest relying app on the estate: an app's terms are agreement releases on the
      // publishing service, the person's acceptance is signed in-app with a DEL-001 session leaf, and the
      // acceptance is visible and withdrawable under "Agreements with apps" on /attestations. Plain
      // site-login with `session_key=`; a self-vault grant on the person's OWN acceptance family. No
      // email, no org, no messaging. The only template it may request asserts who someone is.
      client_id: 'demo-terms',
      remembered_consent: 'on',
      name: 'Terms demo',
      // EXACT MATCH (CN-1). The Worker's hostname is read from the deploy output, never guessed; the
      // Vite dev origin is the second entry. Both end in `/` because the client's redirectUri is `${origin}/`.
      redirect_uris: [
        'https://demo-terms-production.richardpedersen3.workers.dev/',
        'http://localhost:5179/',
      ],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      // spec 345 — read+write on the person's own acceptance records, one per accepted release
      // (`agreement-acceptance:<releaseId>`); the anchored `*` is the form `vault:newcity:*` already uses.
      self_vault_grant: {
        server: VAULT_SERVER_ID,
        resources: ['vault:agreement-acceptance:*'],
        ops: ['read', 'write'],
      },
      // Registers no messaging capability (the gather-app precedent, measured 2026-09-15).
      provisioning: { communityMessaging: false },
      // No `standingGrant`: a ceremony that carries a session key is per-connect by construction
      // (onboarding.ts givePermission), so there is nothing to reuse.
    },
    {
      client_id: 'skills-app',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['related-orgs', 'library', 'channels', 'app-invite'],
      remembered_consent: 'on',
      name: 'Skills',
      // EXACT MATCH (CN-1) — a redirect_uri that is not listed here is refused, so the app's own
      // custom domain has to be registered before anyone can sign in from it. FIRST on purpose: the
      // front-channel sign-out (app/logout) takes the first https URI per client for the `/sso-logout`
      // hop, and on faithnet that must reach skills.faithnet.io. The pages.dev origin stays — it is
      // the Pages project's permanent hostname and what preview deploys serve from.
      redirect_uris: [
        'https://skills.faithnet.io/',
        'https://skills-web-7ar.pages.dev/',
        'http://localhost:5190/',
        // Translation workbench (skills repo) signs in as this same client. Without the exact
        // URI, Create <team>.org from workbench.faithnet.io fail-closes as "Request blocked /
        // Only start setup from a site you trust." Local vite is :5192 (5190/5191 are skill-web).
        'https://workbench.faithnet.io/',
        'http://localhost:5192/',
        // ISL evaluation workbench (isl-discovery-harness, apps/isl-eval-workbench) signs in as this same client:
        // its readers connect with their own Home (social or passkey) and are admitted by the workbench's own list.
        // Local vite is :5197.
        'https://isl-workbench.faithnet.io/',
        'http://localhost:5197/',
      ],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login', 'org-create', 'service-agent-wire'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      // `skills-agent.svc` — the service agent orgs grant to and skills-a2a signs AS. It is
      // custodied by a SIWE credential in its owner's Home, NOT by skills-a2a: the worker signs with
      // a KMS key that the `service-agent-wire` ceremony authorizes as a DELEGATE, so a compromise of
      // the worker yields something the custodian revokes rather than the identity itself
      // (ADR-0019 + docs/architecture/agent-rules/service-agent-signing.md).
      //
      // It replaces 0x2aF8853D…, which was deployed custodied by the KMS key DIRECTLY — "no held
      // key" but the service was still the custodian, which is the shape the rule forbids. Grants
      // minted to that address name a delegate this worker can no longer present a wire for and must
      // be re-minted. NOT the shared `delegate` above, which a dozen entries name.
      //
      // A DIFFERENT SA PER IDENTITY UNIVERSE, same as field-app below: the faithnet deploy sets
      // NEXT_PUBLIC_SKILLS_SERVICE_SA to `skills-service.svc` on 34348
      // (0x6F976a629b170b705E21c39D3489892FBbe9a86b) — minted and custodied SOLELY by its owner's
      // SIWE account, which is why it replaced the demo-persona-custodied `skills-agent.svc`
      // (0x6723CBCE…aAe0) this repo had seeded. The default stays base-sepolia's. Without the
      // override, a faithnet org's grant names an identity that has no code on faithchain and
      // skills-a2a can present no wire for it — a refusal at the far side with no local symptom.
      operational_delegate:
        process.env.NEXT_PUBLIC_SKILLS_SERVICE_SA || '0x9c9b7aDd48B001CC3b4672911972b2e6feDCC95F',
      // Where the service-agent-wire ceremony talks to skills-a2a. One worker name, both universes:
      // the skills stack CUT OVER to faithnet in place rather than running a parallel deployment,
      // so `skills-a2a-production` IS the faithnet worker. Overridable all the same.
      serviceAgentConfig: {
        a2aBase:
          process.env.NEXT_PUBLIC_SKILLS_A2A_BASE ||
          'https://skills-a2a-production.richardpedersen3.workers.dev',
      },
    },
    // commons-app — the reference third-party app from the PUBLIC starter repo
    // (agentic-primitives-starter, apps/commons). It is the one entry here that exists to be COPIED:
    // a plain relying app with no privileged template, no social custody, and no payment config —
    // exactly what a member gets from the self-service registry at /developer.
    //
    // It is curated rather than self-registered only so the starter runs against a fresh deployment
    // before anyone has opened the portal. A developer deploying their own copy registers THEIR
    // origin at /developer instead of editing this file.
    {
      client_id: 'commons-app',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['related-orgs', 'inbox'],
      remembered_consent: 'on',
      name: 'Commons',
      // The deployed starter, plus `wrangler dev` on 8799. Exact match (CN-1), so the trailing
      // slash is load-bearing — and note the `-production` suffix: `wrangler deploy --env
      // production` names the Worker `<name>-<env>`, so the origin is NOT `commons.workers.dev`.
      // A developer deploying their own copy adds THEIR origin through /developer, not here.
      redirect_uris: [
        'https://commons-production.richardpedersen3.workers.dev/',
        'http://localhost:8799/',
        'http://127.0.0.1:8799/',
      ],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login', 'org-create'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
    },
    // engage-app — the engagement layer for faith and impact work (agentictrustlabs/engage). Turns a
    // stated need into a mandate-authorized, receipted fulfilment. Login-grade connect via the
    // Personal Home; no PII held by the broker.
    //
    // `org-create` for the same reason skills has it: a DOMAIN in that app is an ORGANIZATION in the
    // member's own Home, holding the domain's published needs/offerings and the agent that runs
    // them. One org per domain, deployed by the member's own credential in a single consent — the
    // app cannot mint it, which is the point.
    {
      client_id: 'engage-app',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['related-orgs', 'library'],
      remembered_consent: 'on',
      name: 'Engage',
      // A redirect_uri is exact-match (CN-1) and is where this broker HANDS OVER an authorization
      // code, so it must name a domain we CONTROL — never a guessed one. An earlier revision of this
      // entry read `https://engage.pages.dev/`, inferred from the project name; that domain belongs
      // to someone else. Cloudflare appends a suffix when a project name is taken, and it did here:
      // the project is `engage-web`, the domain is `engage-web-7um.pages.dev`. Read from
      // `wrangler pages project list`, never derived.
      redirect_uris: [
        'https://engage-web-7um.pages.dev/',
        'http://localhost:5173/',
        // Local-stack dev: engage-web moves off 5173 (demo-web holds it there) to 5177.
        'http://localhost:5177/',
        // Field Workspace still sends `engage-app` today (field-a2a accepts that audience until
        // field-app tokens exist). Without this exact URI, Home fail-closes the enroll as
        // "Request blocked / Only start setup from a site you trust." Comes off this list once
        // field-web's CLIENT_ID is `field-app`.
        'https://field-web.richardpedersen3.workers.dev/',
        'http://localhost:5174/',
        'http://127.0.0.1:5174/',
      ],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login', 'org-create', 'service-agent-wire'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      // `engage-service.svc` — the service agent orgs grant to and engage-a2a signs AS. Custodied
      // OUTSIDE engage-a2a (1 custodian, 0 passkeys on chain today); the worker signs with a KMS key
      // the `service-agent-wire` ceremony authorizes as a DELEGATE, so compromising the worker
      // yields something the custodian revokes rather than the identity itself (ADR-0019 +
      // docs/architecture/agent-rules/service-agent-signing.md).
      //
      // engage-a2a asserts that separation at RUNTIME rather than trusting this comment: it reads
      // `isCustodian(kmsKey)` on this SA before its first signature and refuses to start if the key
      // it signs with is also a custodian of the identity it signs as. See engage's
      // `apps/engage-a2a/src/custody.ts`.
      //
      // NOT the shared `delegate` above, which a dozen entries name — operational authority granted
      // to that address is granted to all of them.
      operational_delegate: '0x0d9be26B9F52AF06354c3eFA19173BcBA60176d3',
      // Where the service-agent-wire ceremony talks to engage-a2a.
      serviceAgentConfig: { a2aBase: 'https://engage-a2a-production.richardpedersen3.workers.dev' },
    },
    // Family Field: founder creates a household; invitees join an existing household. Neither client
    // receives Ask, payment, or operational authority through the shared login-only delegate.
    {
      client_id: 'wanderwell-studio', name: 'Wanderwell Studio',
      remembered_consent: 'on',
      redirect_uris: ['https://ap-family.faithnet.io/', 'http://127.0.0.1:5189/', 'http://localhost:5189/'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      allowed_scopes: ['openid', 'agent'], allowed_delegation_templates: ['site-login', 'org-create'],
      home_api_bearer: ['session-token', 'related-orgs'], socialCustody: true,
      setup_notice: 'Studio can read and save the private Wanderwell Studio profile for a business you steward. Creating a business agent requires your approval.',
    },
    ...(['family-field', 'family-field-join'] as const).map(client_id => ({
      client_id,
      // The Home routes Family Field calls with its OWN id_token (packages/home-adapter: the API-token exchange, the family's
      // organizations, friend invites, the profile and household stewards). Every other route refuses it.
      home_api_bearer: ['session-token', 'related-orgs', 'friend-invite', 'profile', 'household-stewards'] as const,
      remembered_consent: 'on' as const,
      name: client_id === 'family-field' ? 'Family Field' : 'Family Field · join your family',
      redirect_uris: ['https://ap-family.faithnet.io/', 'https://family-field.tiledfacet64.chatgpt.site/', 'http://127.0.0.1:5189/', 'http://localhost:5189/'],
      allowed_scopes: ['openid', 'profile', 'agent'],
      allowed_delegation_templates: ['site-login', 'ask-as-me'],
      ask_with_login: true,
      ask_delegate: '0x31c1307aa8529096ec1fa38226c708bc558ffc4b' as const,
      member_library_artifacts: ['family-field-plan-v1'],
      // A household's second steward (a leader who may decide): the steward approves at Home, the invitee accepts at theirs.
      steward_invitations: true,
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0' as const,
      socialCustody: true,
      // Home approves a revocable, read-only profile grant at connect. Family Field displays
      // the name/photo via /connect/profile; it receives no profile write or payment authority.
      read_grant: { resources: ['vault:impact-profile'] },
      setup_notice: client_id === 'family-field'
        ? 'Home will prepare your personal treasury using the existing SHEQL starter flow. Your household is set up in Family Field, with one approval here, when you ask for it. No spending permission is granted.'
        : 'Home will prepare your personal treasury using the existing SHEQL starter flow. Accept the invitation to join your family; this connection does not create another household or grant spending permission.',
    })),
    // field-app — Field Circles / Field Workspace (agentictrustlabs/engage apps/field-*).
    // A SEPARATE product (ADR-0007), not a mode of Engage. Login-grade connect via the Personal
    // Home; no PII held by the broker. No service-agent-wire yet — field-a2a signs nothing as
    // itself until F2 (outbound send). operational_delegate is field-service.svc, not the
    // shared `delegate` below.
    {
      client_id: 'field-app',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['related-orgs', 'library', 'app-invite'],
      remembered_consent: 'on',
      name: 'Field',
      redirect_uris: [
        // faithnet universe (chain 34348) — only present when the deploy sets it (field.faithnet.io);
        // production's list is unchanged. Same env-gating as gather-app below. FIRST on purpose:
        // the front-channel sign-out (app/logout) takes the first https URI per client for the
        // `/sso-logout` hop, and a faithnet sign-out must reach field.faithnet.io, not production.
        ...(process.env.NEXT_PUBLIC_FIELD_ORIGIN ? [process.env.NEXT_PUBLIC_FIELD_ORIGIN] : []),
        'https://field-web.richardpedersen3.workers.dev/',
        'http://localhost:5174/',
        'http://127.0.0.1:5174/',
        // HeartCoach (agentictrustlabs/engage apps/coach-*) signs in AS field-app until `coach-app` is
        // registered here — a RECORDED WIDENING (owner decision 2026-09-28, option B): a Field token also
        // serves HeartCoach. Fixed, known URLs, present on every deploy (same reasoning as
        // churchglobalgather27 under gather-app). Comes off this list, and coach-a2a's SESSION_AUDS
        // drops field-app, the day coach-app is a client of its own.
        'https://coach.faithnet.io/',
        'https://heartcoach.faithnet.io/',
        'http://localhost:5176/',
        'http://127.0.0.1:5176/',
      ],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: [
        'site-login',
        'org-create',
        'workspace-create',
        // P4 — workspace membership, two ceremonies around one stash (/connect/workspace-invite):
        // the custodian signs the member's access in; the member claims it into their own tree.
        'workspace-member-invite',
        'workspace-join',
        'service-agent-wire',
        // Spec 397 — the person's wire to field-a2a's OWN key, pinned to harness.ask: Field's Ask, off the
        // workspace's screens (DMs, Activity, Files), puts the question to the person's own agent as them.
        'ask-as-me',
      ],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      // The key field-a2a signs A2A-Session assertions with — its AKCS custody key, a DIFFERENT one per
      // universe (faithnet sets NEXT_PUBLIC_FIELD_ASK_DELEGATE to the 34348 key; the default is
      // production's). It must equal field-a2a's KMS_SIGNER_ADDRESS or the wire names a key the
      // Worker cannot present.
      ask_delegate: (process.env.NEXT_PUBLIC_FIELD_ASK_DELEGATE || '0xb6fb1ce89c3d3d8da7df378ed5cdc6e79cdc9260') as `0x${string}`,
      libraryFolders: ['field'],
      // Spec 412 W6 — Field reads the person's OWN messages (the DMs screen; the game's whispers land
      // in a character's inbox). demo-signin mints this on every sign-in (enter-as included), person →
      // the interactions service SA, revocable by the person alone at Home. `inbox.get` needs
      // `vault:inbox.data`; `inbox.body.get` needs `vault:message.body:dm:*` (interactions-do OP_RESOURCE).
      read_grant: { resources: ['vault:inbox.data', 'vault:message.body:dm:*'] },
      // field-service.svc — a DIFFERENT SA per identity universe (the faithnet deploy sets
      // NEXT_PUBLIC_FIELD_SERVICE_SA to the SA minted on 34348; default is base-sepolia's).
      operational_delegate:
        process.env.NEXT_PUBLIC_FIELD_SERVICE_SA || '0xD1F7Ef18537eFDBfE0cA265F60f7A59333066f20',
      serviceAgentConfig: {
        a2aBase:
          process.env.NEXT_PUBLIC_FIELD_A2A_BASE ||
          'https://field-a2a-production.richardpedersen3.workers.dev',
      },
    },
    // isl-workbench — the ISL evaluation workbench (agentictrustlabs isl-discovery-harness, apps/isl-eval-workbench),
    // a web app over the ISL WORKSPACE AGENT (`isl.workspace`, kind service, serviceRole workspace, governed by `isl.org`)
    // whose A2A door is isl-a2a and whose data sits in the ISL MCP behind it — the Field shape. Readers are members of
    // `isl.org`; the person who creates the workspace custodies it and stewards it. `service-agent-wire` authorizes the
    // door's AKCS key as the workspace's DELEGATE (never its identity). `ask-as-me` and `ask_delegate` are added once
    // that key exists (its address must equal the door's signer). Until the workbench switches to this client it signs
    // in as `skills-app`, whose list also carries the workbench's URI.
    {
      client_id: 'isl-workbench',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['app-invite'],
      remembered_consent: 'on',
      name: 'ISL evaluation workbench',
      redirect_uris: [
        'https://isl-workbench.faithnet.io/',
        'http://localhost:5197/',
        'http://127.0.0.1:5197/',
      ],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: [
        'site-login',
        'org-create',
        'workspace-create',
        'workspace-member-invite',
        'workspace-join',
        'service-agent-wire',
        // the workspace's custodian lets the workspace agent call ONE named agent as the workspace (the ISL coordinator
        // scientist, 2026-11-27): a session wire with allowedTargets = [that agent], harness.ask only, 90 days
        'peer-session',
      ],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      serviceAgentConfig: {
        a2aBase: process.env.NEXT_PUBLIC_ISL_A2A_BASE || 'https://isl-a2a.faithnet.io',
      },
    },
    // isl-publishing — the ISL publishing site (agentictrustlabs isl-discovery-harness, apps/isl-publishing-web over the
    // gateway apps/isl-publishing-a2a): entitled readers read the ISL works, a publisher publishes, and an entitled person
    // submits a paper to be indexed (paper intake). Every read is entitled at the gateway (readers.ts); this registration
    // only lets a person sign in. `ask_delegate` is the gateway's asking key (PUBLISHING_PRIVATE_KEY; its address is
    // served at /api/ask-delegate); `ask-as-me` lets the gateway ask the person's agent on their behalf.
    {
      client_id: 'isl-publishing',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['related-orgs', 'library'],
      remembered_consent: 'on',
      name: 'ISL Publishing',
      redirect_uris: [
        'https://isl-publishing-web.richardpedersen3.workers.dev/',
        'http://localhost:5173/',
        'http://127.0.0.1:5173/',
      ],
      allowed_scopes: ['openid', 'agent', 'profile'],
      allowed_delegation_templates: ['site-login', 'ask-as-me', 'org-create'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      ask_delegate: '0x6769dfa0d3c991208cc7f86258b7d0f9cda5ebc5',
      ask_with_login: true,
    },
    // ws-pilot — the first workspace generated by `create-ap-workspace` (code/estateCreator/create-ap-workspace), run
    // on faithnet to prove the workspace path end to end: ws-pilot-web signs a person in, ws-pilot-a2a is the workspace
    // agent's door (admits by /connect/related-orgs, reads its playbook through archetypeAssignmentGet as that person,
    // refuses without one), ws-pilot-mcp holds its data behind a service binding. It was self-registered at
    // /developer/apps with site-login only; this static entry supersedes that (static wins in resolveClient) so the
    // custodian can run workspace-create and service-agent-wire. Same shape as isl-workbench. A pilot: remove it when the
    // CLI's own registration step lands.
    {
      client_id: 'ws-pilot',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['related-orgs', 'channels'],
      remembered_consent: 'on',
      name: 'Workspace pilot',
      redirect_uris: [
        'https://ws-pilot-web-faithnet.richardpedersen3.workers.dev/',
      ],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: [
        'site-login',
        'workspace-create',
        'workspace-member-invite',
        'workspace-join',
        'service-agent-wire',
      ],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      serviceAgentConfig: {
        a2aBase: 'https://ws-pilot-a2a-faithnet.richardpedersen3.workers.dev',
      },
    },
    // gather-app — Gather27 (agentictrustlabs/engage apps/gather27-*). Find a group near you;
    // invite-driven host onboarding; events live in the host org vault. Login-grade connect via
    // the Personal Home.
    //
    // `service-agent-wire` — the Gather27 WORKSPACE is a service-class agent (kind 'workspace',
    // ADR-0046: a service ROLE that mirrors treasury, never extends it). Its vault holds the roster
    // of member organizations; the ceremony authorizes gather27-a2a's KMS key as the workspace's
    // DELEGATE, and that wire is the ONLY delegation the roster read path presents. The workspace is
    // custodied by the Gather org's custodian, who runs the ceremony from Home against a2aBase.
    {
      client_id: 'gather-app',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['related-orgs', 'app-invite'],
      remembered_consent: 'on',
      // Gather's own brand is two words, and the enroll screen shows this verbatim as
      // "Continue to <name>".
      name: 'Gather 27',
      // Round-4 — Gather is starting hosts on ONE door. A host arrives from a Gather registration
      // email, so email is the method they already proved they have; offering four more is four
      // more ways for a church admin to get stuck. Everything else still works and is one line
      // away — see `signInMethods` in whitelabel/schema.ts.
      signInMethods: ['email'],
      // faithnet demo (chain 34348): let a phone/Google sign-in bootstrap a KMS-custodied home
      // THROUGH the gather connect flow. Off by default so production impact-agent.me keeps the
      // login-grade posture (a relying app does not mint custody). ADR-0011 still holds: the phone
      // is contact-control, and C_sub (KMS), not the phone, is the on-chain custodian.
      socialCustody: process.env.NEXT_PUBLIC_GATHER_SOCIAL_CUSTODY === 'true',
      redirect_uris: [
        // faithnet universe (chain 34348) — only present when the deploy sets it; production's list
        // is unchanged. Round-4 D14 made Gather THREE websites, so this is a LIST: set
        // NEXT_PUBLIC_GATHER_ORIGINS to the host surface, the ops console and the public map.
        // Without all three, signing in from the missing one shows "Request blocked".
        //
        // FIRST on purpose, and the HOST surface first within the list: several consumers take the
        // first https URI as the app's canonical address — the org-invite return URL
        // (server/connect/org-invite-lookup.ts) and the front-channel sign-out hop. Those must reach
        // the host surface, not the ops console. Same reasoning as field-app above.
        // The workers.dev and churchglobal deployments were deleted 2026-10-15; Gather runs on
        // gccommons.app and reaches this list only through the variables above.
        ...gatherSurfaceOrigins(process.env.NEXT_PUBLIC_GATHER_ORIGINS, process.env.NEXT_PUBLIC_GATHER_ORIGIN),
        'http://localhost:5175/',
        'http://127.0.0.1:5175/',
      ],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login', 'org-create', 'service-agent-wire'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      // Where the service-agent-wire ceremony talks to gather27-a2a. Only when the deployment names
      // one — the old workers.dev default was deleted 2026-10-15, and an unset base refuses honestly.
      ...(process.env.NEXT_PUBLIC_GATHER_A2A_BASE ? { serviceAgentConfig: { a2aBase: process.env.NEXT_PUBLIC_GATHER_A2A_BASE } } : {}),
      // Each host org grants the WORKSPACE a read of its own listing record at connect time: the
      // workspace roster reads listings in place, never copies them (org_read_grant — see schema).
      org_read_grant: {
        delegate: (process.env.NEXT_PUBLIC_GATHER_WORKSPACE_SA || '0xcE7bb378e132Cd373B366746B5F43533f9777Da7') as `0x${string}`, // gather27-workspace (faithnet SA when set)
        server: VAULT_SERVER_ID,
        resources: ['vault:gather27:listing'],
      },
      // spec 345 — round-2 D3 individual custody: a person publishing under their own name (no
      // org) needs read+write on their OWN vault's listing record, minted on plain sign-in. Fixes
      // the self-as-org incident (existingOrg pointed at the person's own address wrote a bogus
      // kind:'org' impact-relationships entry) by never touching org machinery at all.
      self_vault_grant: {
        server: VAULT_SERVER_ID,
        resources: ['vault:gather27:listing'],
        ops: ['read', 'write'],
      },
      // Sign-in performance, measured live 2026-09-15: pressing Allow to the popup closing took 31 s,
      // of which ~18 s was the community-messaging wire provisioned once per managed org and ~11 s
      // the related-orgs read that only feeds it. Gather registers no messaging capability, so it
      // gets neither. Gated HERE, per client: every other app is untouched (whitelabel/provisioning.test.ts).
      provisioning: { communityMessaging: false },
      // ...and 4.4 s was an on-chain approval of two digests that never change between sign-ins
      // (site grant + self-vault grant). Reuse the standing grant instead; a refused reuse still
      // falls back to a fresh mint (RecognizedEnroll).
      standingGrant: 'with-self-vault',
      // Gather asks a host for an email twice today: once to sign in, once on the listing form. The
      // second one was a different address nobody reconciled, so it is being removed and the signed-in
      // address takes its place (R5.3, 2026-09-15). The value is the member's OWN verified email off
      // their vault profile, handed over at /oidc/authorize-grant and re-gated there against this list;
      // consent says so on the sheet. Only this client: whitelabel/provisioning.test.ts pins that.
      idTokenClaims: ['email'],
    },
    // skills-corpus — the SKILL.md ceremony/admin surface (owner claims a skillset).
    {
      client_id: 'skills-corpus',
      remembered_consent: 'on',
      name: 'Skills Corpus (admin)',
      redirect_uris: ['https://skills-corpus.richardpedersen3.workers.dev/', 'http://localhost:8996/'],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
    },
    // spec 294 — the SIMPLE demo (apps/demo-web). Unlike the relying apps below, demo-web is a
    // self-contained demo that bootstraps its OWN Smart Agent across SIWE / passkey / social. So its
    // social (OIDC) sign-in is custody-grade (`socialCustody: true`) — the OIDC custodian deploys + signs
    // for the SA directly, giving tri-custody parity with the SIWE/passkey paths. NOT a pattern for true
    // relying apps (which stay login-grade + onboard via the Personal Home).
    {
      client_id: 'demo-web',
      remembered_consent: 'on',
      name: 'agenticprimitives demo',
      redirect_uris: ['https://agenticprimitives-demo.pages.dev/', 'http://localhost:5173/'],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      socialCustody: true,
    },
    {
      // demo-web-pro (Treasury service-agent story). Uses quick-connect / demo personas locally:
      // Alice + Bob ARE Home demo people, so their Person Smart Agents and custodian signatures come
      // from the Home. The site delegation is unused (web-pro signs userOps + custody typed-data
      // directly via the persona's custodian), but a registered client_id is required by /connect/demo-signin.
      client_id: 'demo-web-pro',
      remembered_consent: 'on',
      name: 'agenticprimitives treasury demo',
      redirect_uris: ['https://agenticprimitives-demo-pro.pages.dev/', 'http://localhost:5273/'],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
    },
    {
      // Game Night (gamenight.faithnet.io; "Pokernight" at poker.faithnet.io until 2026-09-14 — the
      // client id and everything bound to it keep the old name, a product rename is copy and DNS) —
      // a card room where people and AI Smart Agents
      // sit at the same table. It was self-registered first; this CURATED entry supersedes it
      // (static wins, and a member entry cannot shadow one), which is what it needs for two things a
      // self-service registration cannot have:
      //
      //   1. `/connect/demo-signin`. The card room offers this Home's demo people on its own sign-in
      //      page, the way demo-web-pro does — same person, same Smart Agent, real custodian
      //      signatures — so a buy-in in the demo exercises a real authority chain, not a mock.
      //   2. `poker-buyin`. Chips are bought with USDC out of the player's own treasury and returned
      //      to it on cash-out, so the app has to be allowed to ask for a payment mandate. That
      //      template is curated-only, deliberately.
      //
      // localhost:5173 is the Vite dev server: the ceremony cannot run against a dev build without a
      // registered http redirect, and the registry allows plain http on localhost only.
      client_id: 'pokernight',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['related-orgs'],
      name: 'Game Night',
      redirect_uris: ['https://gamenight.faithnet.io/', 'https://poker.faithnet.io/', 'http://localhost:5173/'],
      // `profile` — the scope that lets this app receive the player's HUMAN name (what they are
      // called, not a `<label>.me` handle). It is an already-advertised scope
      // (`.well-known/openid-configuration`) that nothing consumed until now; the Home puts the
      // name on the id_token's `agent_name` claim for scoped clients whose account is nameless, so
      // a table can label a seat instead of rendering `0x1234…abcd`. Registry-gated on purpose: a
      // `scope=` request parameter is attacker-supplied, this entry is curated (same rule as the
      // app's name and logo at consent).
      allowed_scopes: ['openid', 'profile', 'agent'],
      // CLUBS (pokernight `docs/WORKSPACES.md`). A poker night belongs to a group, and that group is
      // a `.workspace` Smart Agent the host custodies — the same shape Field and Gather27 use, and
      // chosen over `.circle` for the same reason: a workspace is what the estate uses when a
      // relying app holds a roster in an agent's vault and gates its own calls on it.
      //
      //   workspace-create        the host charters the club under their own name
      //   workspace-member-invite / workspace-join   the two legs of the single-use membership
      //                           handoff at /connect/workspace-invite
      //   service-agent-wire      the club authorizes the card room's KMS key as its DELEGATE, so
      //                           the club's own agent can act between sessions (the weekly
      //                           invitation goes out when nobody is looking). A wire, never custody.
      //
      // All four are curated-only — `SELF_SERVICE_TEMPLATES` is `['site-login','org-create']` — which
      // is why this entry exists rather than the self-registration the card room started with.
      allowed_delegation_templates: [
        'site-login',
        'poker-buyin',
        'workspace-create',
        'workspace-member-invite',
        'workspace-join',
        'service-agent-wire',
        // A MISSION REGISTERS: an org-create (purpose `mission`) that carries `registry_entry` and ends with
        // the organization listed in the card room's mission registry (`missionRegistryConfig` below).
        'org-create',
        // A CHARACTER IS A PERSON OF YOURS. Taking a part in Mystery Night charters another person agent in
        // the player's OWN home — person-class, `.me`-named, never their default — with a vault of its own
        // for what that character comes to know. Idempotent by name, which is what lets the same character
        // come back for the next game rather than starting over as a stranger with the same face.
        'person-create',
      ],
      // THE MISSION REGISTRY (Game Night `docs/MISSION-REGISTRY.md`): `urn:ap:registry:gamenight-missions`
      // on this chain's AgentRegistryBase, controlled by the card room's registry operator agent. Named
      // here so the org-create ceremony lists into it and nowhere else.
      missionRegistryConfig: { registryId: 'urn:ap:registry:gamenight-missions' },
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      // A PERSON AT THE CARD ROOM IS NAMED. The card room addresses a person's agent by its public name and
      // nothing else — the table asks `alice.me` for advice, records her hands to `alice.me`, and hires her
      // coach through `alice.me`'s playbook — so a nameless agent (an email or phone home that never claimed a
      // name) can have no coach and no memory there, however the connect-time defaults went. A person who
      // arrived by email sat down with the house coach and no way to see why (2026-09-13). Claim the name
      // on the way in, once, and everything after it works.
      requireNamedAgent: true,
      // Where the `service-agent-wire` ceremony reads the card room's signing key and hands back the
      // signed wire (`/admin/signer-address`, `/admin/service-wire`). The TABLES worker, because that
      // is the thing that holds the key and reads the club's vault — pokernight has no separate a2a
      // worker, and inventing one to match another app's layout would be shape-matching, not design.
      //
      // NOTE there is deliberately no `operational_delegate` here. That field mints an org→agent
      // OPERATIONAL INTENT grant at org-create so an app can submit endeavor intents; the card room
      // submits none, and a grant nobody redeems is authority sitting there for no reason. The wire
      // above is the rail this app actually needs, and it names its delegate at ceremony time from
      // the service's own answer rather than from this file.
      serviceAgentConfig: {
        a2aBase: process.env.NEXT_PUBLIC_POKERNIGHT_A2A_BASE || 'https://tables.faithnet.io',
      },
      // The caps the ceremony binds into the mandate. `payee` is the Poker Site Treasury on
      // faithchain; `asset` is the chain's test USDC (6dp). A buy-in is at most 200 USDC, a night at
      // most 1000 across at most 5 buy-ins, and the window is a day — a session, not a standing
      // arrangement.
      //
      // `pull`, emphatically NOT `push`. A push ceremony CHARGES as it mints (onboarding.ts's
      // all-custodian charge, gated on `mode !== 'pull'`), which is right for pay-per-read: you
      // authorise and pay in one act. A buy-in is the opposite — the player authorises a ceiling now
      // and the card room takes a buy-in only when they actually sit down. With `push` the ceremony
      // took 200 USDC at the moment of approval, for nothing, and the player then paid a second 200
      // for the real seat. `pull` mints the mandate and moves no money.
      paymentConfig: {
        // Generation 4 (spec 445, 2026-11-11): the Poker Site Treasury re-chartered by pokernight's provision-house.mts
        // (gen-1 0xf6F48aF1… is orphaned history).
        payee: '0x989121B74c96dF8Cc82beebf4C46Ec0C6D6C09f3',
        // THE SHEQEL, deployed on faithchain — the card room's own coin and the only currency it
        // settles in (`contracts/src/Sheqel.sol` in the pokernight repo). This line and
        // `new_member.currency.asset` below MUST AGREE: `memberCurrencyPlan` refuses the whole
        // capability while they differ, because opening an account for one token and minting a
        // mandate over another is the failure worth making impossible.
        asset: '0xa14E4a9447607c1233DcE34dB6Ead47C094f6141',
        maxAmountPerCharge: '200000000',
        maxAggregate: '1000000000',
        maxRedemptionsPerWindow: 5,
        windowSeconds: 86400,
        mode: 'pull',
        // ⚠️ PLACEHOLDER — THE POKER SERVICE AGENT'S SA. Who may PRESENT the mandate, as distinct
        // from `payee`, who receives the coin. The house treasury above collects; the card room's
        // service agent is the account that actually holds a signing key and redeems. Until this is
        // filled in the delegate stays the payee, which is byte-for-byte what `mode: 'pull'` minted
        // before this field existed. It MUST NOT be the shared `delegate` above — spend authority
        // granted to that address is granted to every registry entry that names it.
        redeemer: '0x31acE8b3B26Bff9C29d09C6347824642DA171784', // gen 4 (spec 445); gen-1 0x0347e808… orphaned
      },
      // What a player needs to exist BEFORE the card room can do anything with them — declared here
      // so the Home sets it up during account creation instead of sending them on an errand.
      //
      //   personal_treasury: a buy-in is USDC out of the player's own account and a cash-out goes
      //     back into it, so a player with no money account can be dealt in but cannot sit down. The
      //     `poker-buyin` mandate above literally has nowhere to point without one — the connect
      //     silently skipped the payment leg for anyone who hadn't already made a treasury by hand.
      //     It is created NAMELESS: nothing at a poker table needs a global handle for it.
      //   collect_name: a table shows who is sitting at it. A phone sign-up otherwise arrives with
      //     no name of any kind and shows as `0x1234…abcd` to the other players, which is the
      //     complaint. `required` because the seat label is not optional at a card table — the
      //     player types a name once, here, and every app that reads their profile has it after.
      //
      //   currency: chips are Sheqels, this card room's own coin. Declaring it here means one
      //     connect covers all three things a player needs to exist: the account (above), 10,000
      //     Sheqels in it, and the card room's own agent allowed to move them within the caps in
      //     `paymentConfig`. That last one used to be a SECOND full redirect ceremony
      //     (`delegation_template=poker-buyin`) the app sent the player back out on.
      //
      // This is the only app with a spend mandate on first connect. Salt Exchange only seeds test funds.
      new_member: {
        personal_treasury: true,
        collect_name: 'required',
        currency: {
          // The deployed Sheqel, identical to `paymentConfig.asset` above and checked against it.
          // This block used to carry the zero address, which is how this registry writes "not
          // deployed" — `memberCurrencyPlan` reads it as "no currency declared" and the whole
          // capability stays off. The token exists now, so the capability is ON for this one app,
          // and the registry tests in `lib/new-member.test.ts` assert that it is on here and off
          // everywhere else.
          asset: '0xa14E4a9447607c1233DcE34dB6Ead47C094f6141',
          name: 'Sheqel',
          plural: 'Sheqels',
          // Sheqel is a 6-decimal token like the chain's other demo assets; `initial_amount` is in
          // its smallest units, so 10000000000 = 10,000 Sheqels. Change BOTH if the deployed token
          // uses different decimals — the figure the player is shown is computed from this pair.
          decimals: 6,
          initial_amount: '10000000000',
          // The card room's chips are play money with a permissionless mint. The Home also PROVES
          // that on chain (a simulated mint) before it seeds anything — see `lib/member-coin.ts`.
          faucet: true,
          spend_grant: true,
        },
      },
    },
    {
      client_id: 'demo-org',
      remembered_consent: 'on',
      name: BRAND_NAME,
      redirect_uris: ['https://agenticprimitives-demo-org.pages.dev/', 'http://localhost:5473/'],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login', 'org-create'],
      // The canonical demo-org delegate SA (ADR-0019). Source of truth — the URL-supplied
      // `delegate` parameter is rejected if it doesn't equal this.
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      // logo omitted → consent shows an initial badge (no spoofable logo).
    },
    // spec 236 — "JP Adopt" relying app (demo prototype): JP runs the adoption program;
    // Impact Community holds the data (PII, signed MOU/WEA) in the member's vault and
    // delegates scoped, revocable access. The consent screen reads "JP Adopt is asking
    // to connect" — JP is the program, not a sub-brand of Impact. The literal name of
    // the real underlying organization is NOT used on the live site (demo disclaimer).
    {
      client_id: 'demo-jp',
      remembered_consent: 'on',
      name: 'JP Adopt',
      redirect_uris: ['https://agenticprimitives-demo-jp.pages.dev/', 'http://localhost:5573/'],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login', 'org-create', 'jp-data-access'],
      // TODO: deploy a JP-specific delegate SA + replace here (SEC-003 follow-up — user has
      // deferred per-app delegates for now; the broker still enforces "delegate matches
      // registered" so a future split is a config-only change).
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
    },
    // spec 250/251 — "Global Switchboard" relying app (demo-gs): a capability/expertise broker.
    // A person signs in (KC individual) or creates a GCO organization (the org holds the GCO
    // role) — both through the shared Global.Church identity, exactly the Phase-2 "one-tap"
    // arrival the Switchboard pilot describes. demo-gs holds no PII; site-login + org-create only.
    {
      client_id: 'demo-gs',
      remembered_consent: 'on',
      name: 'Global Switchboard',
      redirect_uris: ['https://agenticprimitives-demo-gs.pages.dev/', 'http://localhost:5673/'],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login', 'org-create'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      requireNamedAgent: true,
    },
    // Seed Bible reader (seed-bible-global-church, packages/seed-bible-ap) — the hello-world reader triad on the
    // faithnet estate: seed-reader.faithnet.io → seed-reader-a2a.faithnet.io (the reader workspace agent). Site-login
    // only; `profile` so the greeting can use the member's name. Same shared relying delegate as the other demo apps.
    {
      client_id: 'seed-bible-reader',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['friend-invite', 'findable'],
      name: 'Seed Bible Reader',
      redirect_uris: [
        'https://seed-reader.faithnet.io/',
        // Global.Church's "familiar first" fork of the reader (global-church/seed-bible-global-church), same client.
        'https://seed-bible.global-church.workers.dev/',
        'http://localhost:5185/',
      ],
      allowed_scopes: ['openid', 'profile', 'agent'],
      // Spec 412 W5 — `ask-as-me`: a reader's highlights, notes and bookmarks are written into THEIR OWN Library
      // (`seed-bible/…`) by THEIR agent, asked as them under this wire by the reader workspace (reader-a2a). The app
      // never holds a write grant on their vault; the one connect mints the wire beside the id_token (ask_with_login).
      allowed_delegation_templates: ['site-login', 'ask-as-me'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      // reader-a2a's asking key (`READER_ASK_PRIVATE_KEY` on seed-bible-reader-a2a-faithnet) — a revocable delegate.
      ask_delegate: (process.env.NEXT_PUBLIC_SEED_BIBLE_READER_ASK_DELEGATE || '0xb77a627a4ad23af518f9626186F7bE4D2cC4BFf1') as `0x${string}`,
      ask_with_login: true,
      // Spec 471 — works for a person whose account is not deployed: their marks are kept in the `seed-bible` folder at
      // their Home under a separate 7-day permission. The private gate's own list must name this app too.
      reserved_records: true,
      libraryFolders: ['seed-bible'],
      // Spec 412 W6 — the reader shows the person's HOME profile (first and last name, photo) as theirs: a read-only,
      // revocable grant for the vault profile alone, minted in the same sign-in. A change made in the reader is
      // proposed (/connect/profile-proposal) and saved by the person at their Home — the app never writes it.
      read_grant: { resources: ['vault:impact-profile'] },
      // People keep the reader open for days; a one-hour sign-in signed them out mid-read. Seven days, this app only.
      session_ttl_seconds: 7 * 24 * 60 * 60,
      // Spec 445 W4 — the first app that skips the sheet for a person who already allowed it. Turned on by the owner on 2026-11-05,
      // ahead of the shadow week, with no operational users yet.
      remembered_consent: 'on',
    },
    // specs 266/267 — "Bible Explorer" relying app: the Verifiable Content Substrate +
    // scripture vertical demo (demo-bible-ontology Worker). Connects via Global.Church
    // identity; site-login + org-create only (no PII held by the broker).
    {
      client_id: 'bible-explorer',
      name: 'Bible Explorer',
      redirect_uris: [
        // faithnet universe (chain 34348) — explorer.faithnet.io, present only when the deploy sets it
        // (same env-gating as field-app). FIRST on purpose: the front-channel sign-out takes the first
        // https URI per client.
        ...(process.env.NEXT_PUBLIC_BIBLE_EXPLORER_ORIGIN ? [process.env.NEXT_PUBLIC_BIBLE_EXPLORER_ORIGIN] : []),
        'https://bible.faithnet.io/',
        'https://demo-bible-ontology-production.richardpedersen3.workers.dev/',
        'http://localhost:5673/',
        'http://localhost:5173/',
      ],
      allowed_scopes: ['openid', 'agent'],
      // spec 272/243 — `x402-pay`: the member authorizes (once) a capped payment delegation from
      // their person-treasury to the lbsb licensed-scripture treasury, redeemed per paid read (x402).
      // Spec 397 — `ask-as-me`: the Explorer's Ask puts the question to the PERSON'S OWN agent as them
      // (their agent then engages scripture-resolver.svc under their standing and reads their context from
      // their own vault — nothing personal leaves the Explorer page). The wire names `ask_delegate`.
      allowed_delegation_templates: ['site-login', 'org-create', 'x402-pay', 'ask-as-me'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      // The Explorer's OWN ask key (AKCS faithnet key 01a145be-…, caller demo-bible-ontology-faithnet): the
      // explorer Worker signs `A2A-Session` assertions with it, so scripture-resolver.svc — the service the
      // person's agent engages — never holds the person's wire. Wires to the earlier key (the service's own
      // 0x43a07B8c…) are refused by the Explorer with `reauthorize`.
      ask_delegate: (process.env.NEXT_PUBLIC_BIBLE_EXPLORER_ASK_DELEGATE || '0x8E86f2e30c67e28ACEA6831354Dd58E484ef359d') as `0x${string}`,
      // The one connect gives the Explorer everything it needs: the ask wire is minted in the plain sign-in.
      ask_with_login: true,
      // x402 push: the connected person's person-treasury pays lbsb-treasury.treasury (the Bible
      // service treasury, custodied by lbsb.svc). The reader redeems at access time (OPEN delegate).
      paymentConfig: {
        // Faithchain defaults. NEXT_PUBLIC_* overrides only if a deploy names the same treasury.
        payee: (process.env.NEXT_PUBLIC_LBSB_TREASURY || '0xed3383cad2d7b95f29586d2037326b029ba82b69') as `0x${string}`,
        asset: (process.env.NEXT_PUBLIC_LBSB_USDC || '0xAe86bE64FAeC447e58DE215787e400DaDDD0FC89') as `0x${string}`,
        maxAmountPerCharge: '60000', // 0.06 USDC — covers the largest tier (Plus); the UI picks the amount
        maxAggregate: '6000000',     // 6 USDC across the delegation's life
        maxRedemptionsPerWindow: 1000,
        windowSeconds: 3600,
        mode: 'push',
      },
    },
    // demo-corpus relying app — connects via Global.Church identity; site-login + org-create
    // (no PII held by the broker). aud = client_id; the allowed origin is derived from the
    // exact-match redirect_uri (CN-1) by `src/lib/oidc-clients.ts`.
    {
      client_id: 'demo-corpus',
      remembered_consent: 'on',
      name: 'Demo Corpus',
      redirect_uris: [
        // faithnet universe — corpus.faithnet.io, env-gated like the explorer above; first on purpose.
        ...(process.env.NEXT_PUBLIC_DEMO_CORPUS_ORIGIN ? [process.env.NEXT_PUBLIC_DEMO_CORPUS_ORIGIN] : []),
        'https://demo-corpus-production.richardpedersen3.workers.dev/',
      ],
      allowed_scopes: ['openid', 'agent'],
      // spec 272 recurring — `subscription-collect`: the corpus OWNER redeems DUE subscribers' standing
      // pull mandates (owner-online, no held key), signed as the collection treasury they custody.
      // spec 266 — `content-signer`: the owner authorizes each content issuer's Cloud-KMS signing key.
      allowed_delegation_templates: ['site-login', 'org-create', 'subscription-collect', 'content-signer'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      // Same Bible service treasury as the Explorer charge: lbsb-treasury.treasury.
      collectionConfig: {
        treasury: (process.env.NEXT_PUBLIC_LBSB_TREASURY || '0xed3383cad2d7b95f29586d2037326b029ba82b69') as `0x${string}`,
        asset: (process.env.NEXT_PUBLIC_LBSB_USDC || '0xAe86bE64FAeC447e58DE215787e400DaDDD0FC89') as `0x${string}`,
        edition: 'lbsb',
        a2aBase: process.env.NEXT_PUBLIC_SCRIPTURE_A2A_BASE || 'https://demo-bible-a2a-production.richardpedersen3.workers.dev',
      },
    },
    // UUPG+ Alliance Engagement Tracker (agentictrustlabs/uupg — the ported demo-uupg) — connects via
    // Global.Church identity; site-login + org-create (the tracker's alliance/org ceremonies hand off
    // to the Home). No PII held by the broker; aud = client_id; allowed origin derived from the
    // exact-match redirect_uri (CN-1) by `src/lib/oidc-clients.ts`.
    {
      client_id: 'uupg-tracker',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['uupg-alliance-request', 'inbox', 'org-invite'],
      remembered_consent: 'on',
      name: 'UUPG+ Tracker',
      redirect_uris: [
        'https://uupg.richardpedersen3.workers.dev/',
        // verifiable-content-demo apps/demo-uupg (the original) — repointed onto this broker.
        'https://demo-uupg-production.richardpedersen3.workers.dev/',
        'https://demo-uupg.richardpedersen3.workers.dev/',
        'https://demo-uupg-production.global-church.workers.dev/',
        // uupg apps/tracker — the hotspot workspace (same product, its own Worker; dev on :8799).
        'https://hotspot-tracker.richardpedersen3.workers.dev/',
        'http://127.0.0.1:8797/',
        'http://localhost:8797/',
        'http://127.0.0.1:8799/',
        'http://localhost:8799/',
      ],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login', 'org-create'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
    },
    // Global.Church Engage (engage.global.church) — GC's engagement dashboard, NOT the `engage-app`
    // above (that is agentictrustlabs/engage, a different product). Server-side sign-in in the
    // openbook-tyndale shape: /api/auth/start 307s here with PKCE + site-login, the code lands at
    // /api/auth/callback and is exchanged server-side; the id_token is the session. `profile` so the
    // member's human name can label the account. No email claim — engage keys identity on `sub`.
    // Re-registers verbatim on gcid.me when GC ID launches.
    // `org-create` for the reason source-publishing has it: an ORGANIZATION that files needs, commitments and
    // engagement attestations in engage is one the person holds at their Home, never a row GC grants. The person
    // creates or picks it here (chooser mode) and engage reads who belongs to it from /connect/related-orgs.
    {
      client_id: 'gc-engage',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['related-orgs'],
      name: 'Global.Church Engage',
      redirect_uris: [
        'https://engage.global.church/api/auth/callback',
        'http://localhost:3000/api/auth/callback',
      ],
      allowed_scopes: ['openid', 'profile', 'agent'],
      allowed_delegation_templates: ['site-login', 'org-create'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      // Spec 445 W4 — turned on by its owner, Global.Church, on 2026-11-05: a person who already allowed it is not asked again.
      // Its sign-in is a full-page `site-login` with no prompt; `org-create` is not a remembered kind and always asks.
      remembered_consent: 'on',
    },
    // Global.Church Platform (platform.global.church) — GC's church explorer, developer portal
    // (API keys) and admin. Same server-side sign-in as `gc-engage` above: /api/auth/start 307s here
    // with PKCE + site-login, the code is exchanged at /api/auth/callback, the id_token is the
    // session. `profile` so the member's human name can label the account and the admin user list.
    // No email claim — platform keys identity on `sub`. Local dev on :3001 so it runs beside engage.
    // Re-registers verbatim on gcid.me when GC ID launches.
    // `org-create` as on `gc-engage`: platform's organization page sends the person here to create or pick the
    // organization they hold, and reads its members from the Home.
    {
      client_id: 'gc-platform',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['related-orgs'],
      name: 'Global.Church Platform',
      redirect_uris: [
        'https://platform.global.church/api/auth/callback',
        'http://localhost:3001/api/auth/callback',
      ],
      allowed_scopes: ['openid', 'profile', 'agent'],
      allowed_delegation_templates: ['site-login', 'org-create'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      // Spec 445 W4 — turned on by its owner, Global.Church, on 2026-11-05: a person who already allowed it is not asked again.
      // Its sign-in is a full-page `site-login` with no prompt; `org-create` is not a remembered kind and always asks.
      remembered_consent: 'on',
    },
    // Engagement Campaign Studio (uupg apps/campaign) — org-scoped ask over demo-a2a needs a
    // session whose `aud` is THIS client_id. Borrowing `uupg-tracker` mints a valid token that
    // demo-a2a then refuses as aud mismatch. Same demo delegate as the other uupg apps.
    {
      client_id: 'campaign-studio',
      remembered_consent: 'on',
      name: 'Engagement Campaign Studio',
      redirect_uris: [
        'https://campaign-studio.richardpedersen3.workers.dev/',
        'http://127.0.0.1:8801/',
        'http://localhost:8801/',
      ],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login', 'org-create'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
    },
    // Single-organization site (agentictrustlabs/uupg apps/org) — ONE Worker serving a dedicated
    // per-org website; the org is resolved from the hostname (or `?org=<label>` on the workers.dev
    // and local-dev origins, which is why those redirect_uris are enough for now). site-login only.
    // NOTE: redirect_uris are EXACT-match (CN-1) — production per-org subdomains
    // (`https://<label>.<zone>/`) must each be registered here explicitly, or clientAllowsRedirect
    // needs a deliberate wildcard-host extension for this client before subdomain routing goes live.
    {
      client_id: 'org-site',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['inbox'],
      remembered_consent: 'on',
      name: 'Organization Site',
      redirect_uris: ['https://uupg-org.richardpedersen3.workers.dev/', 'https://org.richardpedersen3.workers.dev/', 'http://127.0.0.1:8798/', 'http://localhost:8798/'],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
    },
    // New City AI family/advisor portal (newcitycase repo, apps/portal) — wealth reporting on the
    // substrate; site-login + org-create (FR-48: the connecting user creates/selects a user-custodied
    // family org at onboarding). Local dev/e2e shares port 8798 with org-site (distinct client_id, so
    // no ambiguity — the RP always sends its own client_id). Delegate is the shared demo delegate SA
    // for now; replace when the portal mints its own service SA.
    {
      client_id: 'newcity-portal',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['related-orgs', 'inbox'],
      remembered_consent: 'on',
      name: 'New City AI Portal',
      redirect_uris: [
        'https://newcity-portal.richardpedersen3.workers.dev/',
        'http://127.0.0.1:8798/',
        'http://localhost:8798/',
      ],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login', 'org-create'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
    },
    // OpenBook × Tyndale (openbook-tyndale.vercel.app) — Tyndale Open Bible Dictionary demo with a
    // server-side "Sign in with Home" flow (its /api/home/start 307s here with PKCE + template=site-login;
    // the code lands at /api/home/callback, exchanged server-side). site-login only; no PII at the broker.
    {
      client_id: 'openbook-tyndale',
      remembered_consent: 'on',
      name: 'OpenBook × Tyndale',
      redirect_uris: [
        'https://openbook-tyndale.vercel.app/api/home/callback',
        'http://localhost:3000/api/home/callback',
      ],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
    },
    // Source Publishing / OpenBook (verifiable-content-demo apps/demo-publishing-*) — stewards publish
    // complete works from their own Home library; publishing is the library's `publish` release over the
    // work manifest, archived by the site. site-login only; no PII at the broker. Quick connect (the sample
    // people) needs this client_id to exist, and the popup/redirect ceremony needs the exact redirect_uri.
    // Lives on the FAITHNET estate (publishing.faithnet.io); the workers.dev origin is its fallback host.
    // FIRST on purpose: the front-channel sign-out takes the first https URI per client.
    {
      client_id: 'source-publishing',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['related-orgs', 'library'],
      remembered_consent: 'on',
      name: 'Source Publishing',
      redirect_uris: [
        'https://publishing.faithnet.io/',
        'https://demo-publishing-web.richardpedersen3.workers.dev/',
        'http://localhost:5177/',
      ],
      // `profile`: the person's HUMAN name rides on `agent_name` for a nameless account, so the one-time
      // "About you" step starts from what they are called rather than 0x…. Registry-gated like pokernight's.
      allowed_scopes: ['openid', 'profile', 'agent'],
      // The email rides the id_token too (registry-gated, consent line added at the grant): the publisher profile's
      // "email — stays in your library" starts from the one the person signed in with instead of an empty box.
      idTokenClaims: ['email'],
      // The app reads the person's CONTACT PROFILE (name, email) from their vault in one call under this grant —
      // reference data it never stores (agent-rules/vault-is-the-record); revocable by the person alone.
      read_grant: { resources: ['vault:impact-profile'] },
      // org-create: a publisher's ORGANIZATION is chosen from the Home roster, never typed; establishing
      // a new one is the Home's org-create ceremony (chooser mode), launched from the wizard's "About you".
      // Spec 412 W5 — `ask-as-me`: the person's wire to the publishing gateway's OWN key, pinned to harness.ask.
      // Publishing a work asks HER AGENT to save the text and the manifest into her Library and to mint the release
      // — her agent writes as her; the app never holds a write grant on her vault (spec 341 §4.3b stands).
      allowed_delegation_templates: ['site-login', 'org-create', 'ask-as-me'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      // The key demo-publishing-a2a signs A2A-Session assertions with (`PUBLISHING_PRIVATE_KEY` on that Worker);
      // `NEXT_PUBLIC_PUBLISHING_ASK_DELEGATE` for another estate. It must equal that Worker's key or the wire names a
      // key the gateway cannot present.
      ask_delegate: (process.env.NEXT_PUBLIC_PUBLISHING_ASK_DELEGATE || '0x94E58bE2CfdD0418E03059BC8596E6f20579c77b') as `0x${string}`,
      libraryFolders: ['publishing'],
    },
    // OpenBook READER (verifiable-content-demo apps/demo-openbook-reader) — readers discover works across publishers
    // through the OpenBook Registry, read with in-browser checks, verify quotes, and buy access. Sign-in is asked only
    // at the moments of value (keep a verified citation, buy access, record what they read); browsing is anonymous.
    // site-login only for now; no PII at the broker beyond the name on the token (`profile`). FIRST https URI on purpose.
    {
      client_id: 'openbook-reader',
      remembered_consent: 'on',
      name: 'OpenBook Reader',
      redirect_uris: [
        'https://reader.faithnet.io/',
        'https://demo-openbook-reader-production.richardpedersen3.workers.dev/',
        'http://localhost:5178/',
      ],
      allowed_scopes: ['openid', 'profile', 'agent'],
      // Spec 412 W5 — `ask-as-me`: what a reader reads, verifies and buys is written into THEIR OWN vault by THEIR agent
      // (a private `openbook/engagement` record per event), asked as them under this wire; the app keeps counts, not people.
      allowed_delegation_templates: ['site-login', 'ask-as-me'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      // The reader Worker's asking key (`READER_ASK_PRIVATE_KEY` on demo-openbook-reader-production) — a revocable delegate.
      ask_delegate: (process.env.NEXT_PUBLIC_OPENBOOK_READER_ASK_DELEGATE || '0xAB29Fb55ded14d3f917e65774988C019068Fc835') as `0x${string}`,
      libraryFolders: ['openbook'],
    },
    // naming-app — the town's naming service (agentictrustlabs/ap-town apps/naming, ap-town spec 431 §5.1). A
    // relying app so that REGISTER leads to CONNECT: a visitor who wants a name signs in here (a new person gets a
    // nameless Home), and the naming service then shows their names and hands every purchase or charter back to
    // this Home to sign. Login-grade; it reads as the person and signs nothing.
    {
      client_id: 'naming-app',
      // The Home routes this app calls with its OWN id_token (person-bearer `appMayBear`); every other route refuses it.
      home_api_bearer: ['related-orgs'],
      remembered_consent: 'on',
      name: 'Names',
      redirect_uris: [
        'https://names.faithnet.io/',
        'http://localhost:5873/',
        'http://localhost:8791/',
      ],
      allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login'],
      delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
      // A person who arrives from the naming service with no Home yet gets one through this flow (KMS custody for a
      // social / email sign-in), nameless, and buys their name next — the register flow's first step.
      socialCustody: true,
    },
  ],
  // Consent disclosure per template — the human-readable can/cannot shown at the permission
  // step. The caveats themselves are contract-enforced (spec 230); this is presentational.
  delegationTemplates: {
    'site-login': {
      canDo: [`Sign in as you in the ${BRAND_COMMUNITY}`, 'Read your community profile'],
      cannotDo: ['Move your funds', 'Add new sign-in methods', 'Change your recovery'],
      expiryDays: 365,
    },
    'org-create': {
      canDo: ['Set up an organization under your name', 'View approved org records for this session'],
      cannotDo: ['Change organization access', 'Add members or move funds', 'Act outside this permission'],
      expiryDays: 365,
    },
    // NAMES NO APP. These lines are rendered VERBATIM by `ConsentSheet` — `fmt` is not applied to
    // `canDo` / `cannotDo` — so a product name written here is shown to every app that requests the
    // template. It said "Create a Field Workspace" and "Authorize Field to act as that workspace",
    // which is what a Poker Night host was shown while chartering their poker club: the wrong
    // product named on the one screen whose whole job is to say who is being trusted with what.
    //
    // "this app" is correct for all of them, and the sheet already shows the asking app's name and
    // domain directly above these bullets, so nothing is lost by not repeating it here.
    //
    // TWO AGENTS, SAID AS TWO (2026-10-02, the owner's rule — `lib/workspace-governor.ts`): a workspace agent is a
    // service and holds no members, so the ceremony charters the ORGANIZATION that governs the workspace first and
    // the workspace under it. The roster is the organization's; the workspace keeps its records. A sheet that
    // said "a workspace" while two agents were being started under the person's name would be the untruth this
    // copy exists to avoid.
    'workspace-create': {
      canDo: [
        'Create an organization under your name, and the workspace it governs',
        'Keep who belongs on the organization, and the workspace’s shared records in its own vault',
        'Authorize this app to act as that workspace, revocably',
      ],
      cannotDo: [
        'Take custody of the organization or the workspace agent away from you',
        'Move funds, or touch your sign-in methods or recovery',
        'Copy records out of steward vaults',
      ],
      expiryDays: 365,
    },
    'workspace-member-invite': {
      canDo: [
        'Invite the person you named into the organization that governs this workspace',
        'Let them read this workspace, revocably',
        'Hold that access for them until they join',
      ],
      cannotDo: [
        'Make them a steward, or change who governs the workspace',
        'Touch their home, their vault, or their sign-in',
        'Move funds',
      ],
      expiryDays: 365,
    },
    'workspace-join': {
      canDo: [
        'Join the organization that governs this workspace, as a member',
        'Add this workspace to the places you can work',
        'Accept the access its steward set aside for you',
      ],
      cannotDo: [
        'Give the workspace anything from your own vault',
        'Make you a steward of it',
        'Move funds, or touch your sign-in methods or recovery',
      ],
      expiryDays: 365,
    },
    // spec 272/243 — pay-per-access for licensed content. Your personal treasury authorizes capped,
    // per-read charges to the content's treasury; you can revoke anytime. The cap + payee are
    // contract-enforced (PaymentEnforcer), not just disclosure.
    'x402-pay': {
      canDo: [
        'Pay a small, capped fee from your personal treasury for each licensed read',
        'Send those payments only to this content provider’s treasury',
      ],
      cannotDo: [
        'Charge more than the per-read cap or the total you approved',
        'Move funds to anyone other than this provider',
        'Touch your sign-in methods or recovery',
      ],
      expiryDays: 365,
    },
    // Pokernight — a table buy-in. Scoped like x402-pay (capped, one payee) but bounded to a SESSION
    // rather than a year: a night at a table is the unit of consent, so this expires in a day and the
    // player re-authorizes next time. The cap the player approves covers the buy-in plus any rebuys
    // they allow; chips still at the table when they leave are returned to the same treasury.
    'poker-buyin': {
      // NAMES NO CURRENCY. It used to say "Move USDC", which stopped being true the day the card room
      // cut over to its own coin — and a consent screen that names the wrong money at the moment
      // somebody approves spending is the worst place in the product to be out of date. The amounts
      // and the coin come from `currencyConsentLines`, generated from `new_member.currency`, so
      // there is now exactly one place that says how much and in what.
      canDo: [
        'Take from the money account you pick, up to the amount you approve, to put chips on the table',
        'Do that again for a rebuy, within that same approved total',
        'Put your remaining chips back into the same account when you leave the table',
      ],
      cannotDo: [
        'Take more than the total you approved, or keep taking it after tonight’s window closes',
        'Send it anywhere but the card room',
        'Touch your sign-in methods or recovery',
      ],
      expiryDays: 1,
    },
    // spec 272 recurring — the corpus OWNER collects due subscriptions: signs, with their own credential,
    // the redemption of each due subscriber's standing pull mandate as the collection treasury they custody.
    'subscription-collect': {
      canDo: [
        'Charge subscribers whose period is due, using the standing mandate each one already authorized',
        'Send each charge only to your content treasury, capped by that mandate',
      ],
      cannotDo: [
        'Charge more than a subscriber authorized, or charge a non-subscriber',
        'Move funds anywhere other than your content treasury',
        'Touch sign-in methods or recovery',
      ],
      expiryDays: 1,
    },
    // spec 266 — the corpus OWNER authorizes each content issuer's Cloud-KMS signing key: signs, with their
    // own credential, a delegation binding each issuer SA (e.g. lbsb.org) → its KMS content-signing key.
    'content-signer': {
      canDo: [
        'Authorize an HSM-backed Cloud KMS key to sign content on behalf of issuers you control (e.g. lbsb.org)',
        'Bind each authorization to a specific issuer + key, revocable later',
      ],
      cannotDo: [
        'Expose or move any signing key (the key never leaves the HSM-backed Cloud KMS)',
        'Authorize signing for an issuer you do not custody',
        'Touch sign-in methods, funds, or recovery',
      ],
      expiryDays: 1,
    },
    // agent-rule `service-agent-signing.md` — you authorize a service's HSM-backed KMS key to act AS
    // an agent you custody (e.g. skills-agent.svc), for ONE kind of message, revocably. The
    // service never holds anything that controls the agent.
    // Spec 397 — the Home MCP's ask wire: what Claude (or any assistant) holds when it connects as a client of you.
    'ask-as-me': {
      canDo: [
        'Put a question to your agent as you — your records, your organizations, your playbook',
      ],
      cannotDo: [
        'Sign anything: every act still waits for your signature at this Home',
        'Move funds, or touch your sign-in methods or recovery',
        'Read anything your agent would not show you',
      ],
      expiryDays: 30,
    },
    // Spec 397 §11 — the act set: one standing wire per act YOU checked, each revocable on its own; a payment wire
    // is from your treasury to one payee with a cap. The ceremony lists the acts; this is the frame around them.
    'act-as-me': {
      canDo: [
        'Run the acts you check below without a second signature, for 30 days',
        'Pay the one payee you name, up to the cap you set, from the treasury you choose',
      ],
      cannotDo: [
        'Run any act you did not check — those still wait for your signature at this Home',
        'Pay anyone else, more than the cap, or from any other treasury',
        'Touch your sign-in methods, your recovery, or your other grants',
      ],
      expiryDays: 30,
    },
    // The steward approves the playbook the app's workspace runs. The Home writes the registry-compiled definition to
    // the workspace's own vault; the app receives nothing but the news that it is there.
    'workspace-playbook': {
      canDo: [
        'Run the workspace by the playbook its domain published, once you approve it here',
        'Read that playbook from the workspace vault, as it does for every task',
      ],
      cannotDo: [
        'Choose or change the playbook itself — you approve the published one, here',
        'Gain any authority from it: a playbook is behaviour, checked again at every run',
        'Move funds, or touch your sign-in methods or recovery',
      ],
    },
    'service-agent-wire': {
      canDo: [
        'Let this service act as an agent you custody, for one specific kind of request',
        'Bind that permission to the service’s HSM-backed key, revocable by you at any time',
      ],
      cannotDo: [
        'Take custody of the agent, or act as it for anything else',
        'Expose or move any signing key (it never leaves the HSM-backed Cloud KMS)',
        'Move funds, or touch your sign-in methods or recovery',
      ],
      expiryDays: 90,
    },
    // spec 247 — JP's adoption program reads + writes the data it holds for you (your
    // profile + program records) in YOUR vault, through this scoped grant. The records
    // stay in your vault; JP holds the permission, not a copy of your data.
    'jp-data-access': {
      canDo: [
        `Sign in as you in the ${BRAND_COMMUNITY}`,
        'Read your profile + adoption records from your vault',
        'Record your MOU, adoption, and program updates into your vault, on your behalf',
      ],
      cannotDo: [
        'Move your funds',
        'Add new sign-in methods or change your recovery',
        'Share your records with anyone else without a new permission',
      ],
      expiryDays: 365,
    },
  },
  // Member-facing copy — the lexicon (docs/portal-lexicon.md). {name} = the member's name;
  // {app} = the missional-community app asking for permission.
  copy: {
    // Arrival into your home.
    arrivalTitle: `Welcome to your ${BRAND_NAME} Community Home`,
    arrivalBody:
      `A place of your own in the ${BRAND_COMMUNITY} — where you oversee what you help lead, manage what you steward, and protect what's entrusted to you.`,
    overviewTitle: "Here's how you'll get set up",
    // ① Secure your home (passkey + found it). The passkey path has two device gestures: create the
    // key (portalStepCreateCta) then approve the setup with it (portalStepCta). Spec 255 — distinct
    // labels so the second OS prompt is clearly NOT a repeat of the first.
    portalStepTitle: 'Secure your home',
    portalStepValue: 'A home of your own that only you can open — using just this device, no password to lose.',
    portalStepCreateCta: 'Create your passkey',
    portalStepCta: 'Approve my setup',
    portalStepBusy: 'Securing your home…',
    portalStepReceipt: 'Your home is secured — only you can open it',
    // Receipt after gesture 1 (passkey created) — spec 255.
    portalKeyCreatedReceiptTitle: 'Passkey created — your key is ready',
    portalKeyCreatedReceiptBody: "This device now holds a key that proves it's you. Nothing left this device.",
    // ② Register your name (rides with ①).
    communityStepTitle: 'Register your name',
    communityStepValue: `Your name in the ${BRAND_COMMUNITY} — so the community and its apps can find you.`,
    communityStepReceipt: `You're registered as {name} — the ${BRAND_COMMUNITY} can find you`,
    // ③ Give an app permission to your resources.
    authorizeStepTitle: 'Allow {app}?',
    authorizeStepValue: 'A specific, revocable permission for {app} to act for you. You decide what it can touch — and can take it back anytime.',
    authorizeStepCta: 'Allow {app}',
    authorizeStepBusy: 'Granting permission to {app}…',
    authorizeStepReceipt: 'Permission granted — {app} can do only what you allowed',
    // Your home (signed in).
    portalTitle: '{name} · your home',
    portalWelcome: 'Welcome to your home',
    portalYouLabel: 'This is you',
    portalManageHeading: 'What you steward',
  },
};

/** The active white-label for this deployment. */
/**
 * Templates whose ceremony ALSO mints a capped payment delegation from the member's treasury.
 *
 * This used to be a bare `template === 'x402-pay'` at each call site, which quietly meant any other
 * payment template completed as an ordinary sign-in and returned no mandate — the app got a session
 * and nothing to spend under, with no error to explain it. Adding a template here is the one place
 * that decides it; the entry still has to carry a `paymentConfig` for the caps.
 */
export const PAYMENT_TEMPLATES: readonly string[] = ['x402-pay', 'poker-buyin'];

export function isPaymentTemplate(template: string | null | undefined): boolean {
  return template != null && PAYMENT_TEMPLATES.includes(template);
}

const studioClients = studioWorkspaces(process.env.NEXT_PUBLIC_AP_WORKSPACES,
  process.env.NEXT_PUBLIC_HOME_ORIGIN ?? '', process.env.NEXT_PUBLIC_A2A_DOMAIN ?? '',
  process.env.NEXT_PUBLIC_CHAIN_ID ?? '', faithImpact.relyingApps);
export const whitelabel: WhiteLabelConfig = studioClients.length
  ? { ...faithImpact, relyingApps: [...faithImpact.relyingApps, ...studioClients] }
  : faithImpact;

/** Interpolate {name} / {app} (and any {token}) into a copy string. Missing tokens stay literal. */
export function fmt(template: string, vars: Record<string, string | undefined> = {}): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);
}

export type { WhiteLabelConfig, WhiteLabelCopy, RelyingApp, ManageableAgent, DelegationTemplate, NewMemberOnboarding, MemberCurrency } from './schema';
