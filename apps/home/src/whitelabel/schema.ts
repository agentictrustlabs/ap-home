// White-label config schema (spec 234 §5/§11). The ONE place a deployment's
// identity, copy, and enabled surfaces live — consumed by the generic Experience
// Layer. Vertical/faith content belongs HERE (app level), never in packages
// (ADR-0021). Build-time only for now; a runtime/on-chain adapter is W4.
//
// All fields are plain data so a future runtime config can serialize them. Copy
// strings may contain {name} / {app} tokens, interpolated by `fmt` (config.ts).

/** Home API routes an app's OWN id_token may be presented to, when its curated entry lists them (`home_api_bearer`).
 *  Each names a route family: `org-invite` covers every steward route that reads its caller through
 *  `callerFromInviteAuth` (invite, predict, decide, remove, agent); `friend-invite` covers its email, lookup and claim.
 *  `org-badges` is read-only: the verified MyOrgWallet badges of one organization the person stewards, and nothing else
 *  of its library. */
export type HomeApiBearerRoute =
  | 'governing-organizations' | 'myorgwallet-admin' | 'related-orgs' | 'app-invite' | 'org-invite' | 'library' | 'channels' | 'inbox' | 'friend-invite' | 'findable'
  | 'profile' | 'household-stewards' | 'uupg-alliance-request' | 'session-token' | 'linkedin-badge' | 'account-badge' | 'org-badges' | 'person-badges' | 'name-search';

/** A relying app registered with this trust site (the OIDC client registry, configured). */
export interface RelyingApp {
  client_id: string;
  /** OPTIONAL — the Home API routes this app may call with its OWN id_token as the bearer (the person's sign-in token
   *  for this app). Every other route takes the person's Home session only: an app the person signed in to must not
   *  act as them, or read their organizations' grants, at their Home beyond what it was registered for. Curated
   *  entries only — a member-registered app is never looked up here, so registering an app buys no bearer. Absent =
   *  none. Checked by `appMayBear` (server/_lib/person-bearer.ts). */
  home_api_bearer?: readonly HomeApiBearerRoute[];
  /** Restrict a relying app to email invitations sent through that app. Claims stay at Home. */
  isolated_friend_invites?: boolean;
  /** Allow the signed-in person to read the verified treasury address projection. */
  verified_treasuries?: boolean;
  /** Exact-match redirect URIs (no substring/prefix — CN-1). */
  redirect_uris: string[];
  allowed_scopes: string[];
  /** Delegation caveat templates this client may request (the template fixes the caveats). */
  allowed_delegation_templates: string[];
  /** OPTIONAL — the app's dedicated service SA for OPERATIONAL INTENT grants (org → agent). When set,
   *  org-create also mints that grant so the app can submit endeavor intents to the org's A2A endpoint
   *  directly instead of proxying through Home. MUST NOT be `delegate`: that address is shared by
   *  several registry entries, and operational authority granted to it is granted to all of them. */
  operational_delegate?: string;
  /** OPTIONAL — a scoped `org → app workspace agent` VAULT READ grant, minted at the org-connect
   *  ceremony (create AND select-existing) alongside the operational-intent grant. For apps whose
   *  workspace agent reads ONE record family from each member org's vault in place (a grant, never
   *  a copy — e.g. Gather27's `vault:gather27:listing`). Minted at the ceremony because that is the
   *  only moment every custody family (KMS / passkey / wallet / demo) can sign as the org — a
   *  relying app never holds the org's key, and persona-sign covers demo accounts only.
   *  `delegate` MUST be the app's dedicated workspace/service SA, never the shared registry
   *  `delegate` (same reasoning as `operational_delegate`). */
  org_read_grant?: {
    delegate: `0x${string}`;
    server: string;
    resources: string[];
    /** What the grant allows on those records. Absent: read only, as every such grant was. Naming `write` or
     *  `delete` makes the organization's vault the place the app KEEPS that record family (a workspace that serves
     *  many organizations and holds none of their records). Naming ops also permits `delegate` to be the client's
     *  own `delegate`, which is sound only when that key belongs to this one client. Review hardest. */
    ops?: readonly ('read' | 'write' | 'delete')[];
  };
  /** OPTIONAL — spec 341 §4.3b / 412: a per-app READ GRANT minted at connect. A scoped, revocable delegation from the
   *  person to the interactions service SA naming these record families (`vault:impact-profile`, say), stored on the
   *  person's own object under this client id; the app then reads those records in ONE call (`record.get` under its
   *  own bearer), no harness, no model — and the person revokes it alone under Connected assistants / App grants.
   *  Read ONLY by construction (`issueReadGrant`); a write is never on this rail. Absent means none, which is what
   *  every client gets today. Turns something ON — review it hardest. */
  read_grant?: { resources: readonly string[] };
  /** OPTIONAL — how long this app's sign-in (its id_token) lasts, in seconds, in place of the deployment's
   *  ID_TOKEN_TTL_SECONDS; bounded by the same floor and 30-day ceiling. For an app people keep open for days. */
  session_ttl_seconds?: number;
  /** OPTIONAL — spec 345. A `delegator = delegate = personSA` grant scoped to the person's OWN
   *  vault record family, minted in the SAME plain sign-in ceremony every relying app already
   *  runs (`givePermission` / template `site-login`) — no org, no team, no stewardship, no
   *  `impact-relationships` write. The resources/ops here are the ONLY scope a self-vault grant
   *  for this client can ever carry; a relying app names its `client_id`, never the scope itself. */
  self_vault_grant?: {
    server: string;
    resources: string[];
    ops: ('read' | 'write' | 'delete')[];
    /** The app's own registered key, when its agent presents the grant to the vault itself (it signs every request).
     *  Absent: the grant names the person, and only something acting as the person can use it. */
    delegate?: string;
    /** What the records are, in the words the approval screen uses for them ("rider" → "the rider records this app
     *  keeps in your own vault"). Lower-case letters, spaces, commas and hyphens only; absent: "the records". */
    about?: string;
  };
  /** OPTIONAL — what Home sets up for the person on a plain sign-in BEYOND the grant itself. Absent
   *  means everything, which is exactly what every client gets today; a client may only turn a leg
   *  OFF, never widen one. `communityMessaging: false` skips the community-messaging wire (and the
   *  related-orgs read that only feeds it) for an app that registers no messaging capability. */
  provisioning?: {
    communityMessaging?: false;
    /** `false` charters the organizations THIS client's people create with NO public name (2026-10-28, Rich): the
     *  org is complete — vault, stewardship, grants, its declared type — and goes by the name its creator typed,
     *  kept in its own `org.profile`. Claiming a public name is a separate act, later, from its Naming page. */
    orgPublicName?: false;
  };
  /** OPTIONAL — `'with-self-vault'` lets the plain sign-in REUSE its standing grant even though the
   *  client declares a self_vault_grant. Both approved digests (site + self-vault) are fixed for a
   *  given client, so the on-chain approval userOp is identical every time; reusing skips it. Absent
   *  keeps the existing rule: a self-vault ceremony is per-connect. /oidc/grant re-verifies on every
   *  use either way, so this is never a bypass. */
  standingGrant?: 'with-self-vault';
  /** OPTIONAL — private contact claims this client's id_token may carry, beyond identity. Absent
   *  means none, which is what every client gets today.
   *
   *  NOTE THE POLARITY. Its two neighbours above can only turn a leg OFF; this one turns something
   *  ON, so it is the field to look at hardest in review. Naming a claim here is the ONLY way an app
   *  receives it, and it still does not produce the value: the email lives in the member's own
   *  encrypted vault, the broker cannot decrypt it, and it reaches the token only because the
   *  member's own session handed it over (the `profile_name` rail — see connect-profile-name.ts).
   *  A client the member registered themselves can never carry this: those are rebuilt field by
   *  field in relying-clients.ts and this field is not among them. */
  idTokenClaims?: readonly 'email'[];
  /** App logo for the consent screen — comes from THIS registered config, never a request
   *  param (anti-spoof). Optional; falls back to an initial badge. */
  logo?: string;
  /** Friendly app name shown at consent (e.g. "Impact"); falls back to the host. From this
   *  registered config only — never a request param (anti-spoof). */
  name?: string;
  /** The CANONICAL relying-site delegate SA address for this client (ADR-0019). This is the
   *  ONLY delegate the broker will mint a grant for; the URL-supplied `delegate` is
   *  treated as untrusted hint and MUST match this. Address format: 0x-prefixed 20-byte hex.
   *  (SEC-001 closure — the broker no longer accepts attacker-chosen delegates.) */
  delegate: `0x${string}`;
  /** Spec 397 — the key an `ask-as-me` wire names for THIS client when it is not `delegate`: an app that
   *  holds a site delegate for sign-in but asks the person's agent from a DIFFERENT key (a Worker's own
   *  custody key that signs `A2A-Session` assertions). Absent ⇒ `delegate`, as the Home MCP's entry has it. */
  ask_delegate?: `0x${string}`;
  /** OPTIONAL — spec 471: may a person use this app without deploying their account? The app then keeps their records in
   *  its own folder at their Home under a separate 7-day permission. The private gate has its own list (`PRIVATE_APPS`),
   *  and both must name the app and the same `ask_delegate`. Absent means no. Turns something ON — review it hardest. */
  reserved_records?: boolean;
  /** OPTIONAL — spec 445: may a sign-in by a person who already allowed this app skip the sheet? Absent means no: the
   *  sheet, every time. `'shadow'` decides and records the decision and still shows the sheet. `'on'` skips it, signing
   *  nothing, when the app asks for nothing more and its wires still verify on chain. Turns something ON — review it hardest. */
  remembered_consent?: 'shadow' | 'on';
  /** The `ask-as-me` wire is minted IN the plain sign-in (one ceremony, one more signature) instead of a separate
   *  ask-as-me connect — for an app whose whole purpose is to put the person's question to their own agent. Needs
   *  `ask_delegate` and `ask-as-me` among the allowed templates; the wire rides the token exchange as
   *  `askDelegation` beside the site `delegation`, verified on its own (ERC-1271, the connecting person, the ask key). */
  ask_with_login?: boolean;
  /** Exact Library artifacts a steward may share in a focused member invitation. Never supplied by a URL. */
  member_library_artifacts?: string[];
  /** May this app open Home's household steward invitation (`/household-steward-invitation`): a steward whose sign-in
   *  holds the household's keys signs the household's oversight grant to a person the app names, and that person accepts
   *  in their own Home. The app never invites or accepts itself. Turns something ON — review it hardest. */
  steward_invitations?: boolean;
  /** Spec 412 — the top-level Library folders THIS app writes into a person's vault (`publishing/…`, `field/…`), so the
   *  Library can say which app a folder belongs to instead of leaving a bare word. Declared by the app's registration —
   *  the app knows where it writes — never inferred from a name. */
  libraryFolders?: readonly string[];
  /** spec 294 — when true, a social (OIDC) sign-in under THIS client_id yields a KMS-CUSTODIED
   *  Smart Agent directly (custody-grade), instead of the default login-grade relying-app path
   *  where members onboard via the Personal Home. A deliberate, registered exception for
   *  SELF-CONTAINED demos (e.g. demo-web) that bootstrap their own SA across SIWE/passkey/social —
   *  NOT for true relying apps (demo-org/jp/gs stay login-grade). Default false/undefined. */
  socialCustody?: boolean;
  /** When true, this relying app cannot authorize a nameless person Smart Agent. Empty `agent_name`
   *  requests must collect/claim a unique Impact name before granting. */
  requireNamedAgent?: boolean;
  /** OPTIONAL — which sign-in methods the enroll screen OFFERS for this client, in the order given.
   *  Absent means all of them, which is what every client did before this existed and still does.
   *
   *  This narrows the DISPLAY only. Nothing is removed from the broker: every method still works,
   *  a home already made with a passkey still signs in, and the returning-member lane
   *  (`SignInView`) deliberately ignores this — an email- or phone-custodied home has to be able to
   *  get back in however it was made. Curating here is a product decision about what to put in
   *  front of a NEW person for one app, never a statement about what the substrate supports. */
  signInMethods?: readonly ('social' | 'email' | 'phone' | 'passkey' | 'name')[];
  /** x402 payment params for the `x402-pay` template (spec 272/243). Present only on clients that
   *  sell paid content. The home mints a `person-treasury → payee` PaymentEnforcer delegation with
   *  these caps; amounts are atomic-unit strings (plain data / JSON-serializable). `mode`: 'push'
   *  (x402 — OPEN delegate, the reader redeems at access) | 'pull' (delegate = payee, the provider
   *  redeems on its own schedule — subscriptions/metered post-pay). Defaults to 'push'. */
  paymentConfig?: {
    payee: `0x${string}`;
    asset: `0x${string}`;
    maxAmountPerCharge: string;
    maxAggregate: string;
    maxRedemptionsPerWindow?: number;
    windowSeconds?: number;
    mode?: 'push' | 'pull';
    /** OPTIONAL — WHO MAY PRESENT THE MANDATE, when that is not the payee.
     *
     *  `mode` answers WHEN money moves; it was also being made to answer WHO may collect, because the
     *  mandate's delegate was derived from it alone (`pull ? payee : OPEN`). Those are two questions.
     *  A card room's coin lands in the house treasury (the payee) but the account that PRESENTS the
     *  mandate is the app's service agent — it holds the signing key, the house treasury does not —
     *  and there was no way for that app to say so: naming its service agent as the payee would have
     *  sent the money to the wrong account, and leaving it as the payee produced a mandate nobody
     *  could redeem. So the collecting account and the redeeming account get their own fields.
     *
     *  DEFAULTS TO THE PAYEE (i.e. exactly today's `pull` behaviour) and is ignored on `push`, whose
     *  delegate is OPEN by construction — so every existing entry is unaffected. MUST be the app's
     *  DEDICATED service SA, never the shared registry `delegate`: spend authority granted to that
     *  address is granted to every entry that names it (same rule as `operational_delegate`). */
    redeemer?: `0x${string}`;
  };
  /** For an OWNER app (e.g. demo-corpus): `a2aBase` is the content service the owner-run `content-signer` ceremony
   *  (spec 266) reads keys from and stores leaves at. The subscription-collection ceremony that also used it (spec 272
   *  recurring) was retired with the identified scripture lanes (private-scripture W5); `treasury`/`asset`/`edition`
   *  remain only as that app's descriptive config. */
  collectionConfig?: {
    treasury: `0x${string}`;
    asset: `0x${string}`;
    edition: string;
    a2aBase: string;
  };
  /** Where the `service-agent-wire` ceremony reads the service's signing key and hands back the
   *  signed wire. Its own field rather than `collectionConfig` because nothing here is payment:
   *  this is the agent-signing rail (agent-rules/service-agent-signing.md). */
  serviceAgentConfig?: {
    a2aBase: string;
  };
  /** May open a one-time review of credential status. No token or credential is given to the app. */
  credentialReview?: boolean;
  /** An app that may ask, at `/wallet-record`, for a credential the MyOrgWallet workspace issues into a vault of the
   *  person who approves it. Home accepts the request only from this app's registered origins and returns the receipt to
   *  `returnPath` on the origin that asked. `badgesOnly` limits the app to asking for one credential to be issued: it
   *  cannot list, import or publish what a vault holds. */
  walletRecordConfig?: {
    returnPath: string;
    badgesOnly?: boolean;
  };
  /** The playbook the `workspace-playbook` ceremony assigns to this app's workspace: the Skills CONTEXT and ARCHETYPE
   *  whose compiled definition the steward approves. CURATED here, never taken from the request, so an app cannot ask
   *  a steward to approve some other behaviour (src/home/workspace-playbook.ts). */
  workspacePlaybookConfig?: {
    context: string;
    archetype: string;
  };
  /** A relying app that keeps a KIT-BUILT REGISTRY (spec 279) its organizations list into: an `org-create` that
   *  carries `registry_entry` ends with the org registered there (`src/lib/mission-registry.ts`). The registry
   *  id is CURATED here, never taken from the request — a write signed by the org's own account must not be
   *  steerable into somebody else's registry. */
  missionRegistryConfig?: {
    registryId: string;
  };
  /** An invited member can approve a personally governed partner organization for this program.
   * Its governor and workspace stewards can read the private index of completed ceremonies. */
  partnerProgram?: { governor: string; workspace: string; purpose: string };
  /** What a member of THIS app is set up with the first time they connect — see {@link NewMemberOnboarding}.
   *
   *  ABSENT MEANS TODAY'S BEHAVIOUR, EXACTLY. Every app that does not carry this field runs the same
   *  ceremony it ran before the field existed: nothing extra is deployed, nothing extra is asked. That
   *  is deliberate and it is the safety property of the whole feature — this is the Home's onboarding
   *  path, shared by every member of the platform, so a new provisioning step has to be something an
   *  app OPTS INTO rather than something every app suddenly inherits. */
  new_member?: NewMemberOnboarding;
  /** Curated setup disclosure, never copied from a dynamic client registration or query string. */
  setup_notice?: string;
}

/**
 * First-connect provisioning a relying app declares for its members (the "what does a person need
 * before this app is usable" contract, stated by the app and honoured by the Home).
 *
 * The Home owns the ceremony; the app owns the requirement. A card room needs a player with a money
 * account and a name to show at the table, so it asks for both; a read-only directory app asks for
 * neither and is not touched. The app never gets to run the ceremony itself — declaring it here is
 * the only way to ask, which is what keeps "the app made me an account" impossible.
 *
 * EVERY field is optional and every omission means "don't". A `{}` here is the same as no field.
 */
export interface NewMemberOnboarding {
  /** Deploy the member's OWN personal treasury (`kind: 'person-treasury'`, custodied by their own
   *  credential, parented to their person SA) as part of first account creation, and record it so
   *  `/connect/related-orgs` discovery finds it.
   *
   *  NAMELESS BY DEFAULT, always — no label is claimed. A treasury's address is its canonical id
   *  (MAM-D4 name deferral), a label is globally unique per subregistry, and this runs for every new
   *  member of an app that asks for it: claiming here would mean racing thousands of people for the
   *  same obvious labels, and a failed claim must never cost someone the account itself. They can
   *  name it later from /treasuries.
   *
   *  The Home CREATES and CUSTODIES the account. Whether it also puts anything IN it is a separate,
   *  separately-gated question — see {@link MemberCurrency}. With no `currency` declared the account
   *  is opened empty, which is what this field alone has always meant. */
  personal_treasury?: boolean;
  /** Ask the member for their human name (what a person is CALLED — "Rich Pedersen"), stored as the
   *  first/last name on their private profile. Omit and they are never asked, which is today's
   *  behaviour: a phone or Google sign-up ends up with no name at all and renders as a truncated
   *  address everywhere, which is exactly the complaint this exists to fix.
   *
   *  This is NOT the `<label>.me` handle. The handle is a globally-unique on-chain name in the agent
   *  naming service and claiming one is a separate, deliberate act the member takes in their own
   *  home (see `requireNamedAgent` for the app-level version of THAT). Accounts made through this
   *  path stay nameless in the naming service on purpose.
   *
   *  'required' — the member must give a name before the connect continues.
   *  'optional' — the field is offered with a way past it. */
  collect_name?: 'required' | 'optional';
  /** THE APP'S OWN COIN — what its members hold, what they start with, and the authority its service
   *  agent needs to move it. Declaring this folds three acts into the ONE connect the member already
   *  makes. See {@link MemberCurrency}. Omit and none of them happen. */
  currency?: MemberCurrency;
}

/**
 * The currency a relying app's members transact in — the generic form of "this app has its own coin".
 *
 * WHY THIS IS A PLATFORM CAPABILITY AND NOT A CARD-ROOM FEATURE. An app with a service type and an
 * app-specific coin is a shape, not a special case: a card room's chips, a co-op's credits, a game's
 * tokens. Every one of them needs the same three things to exist before the app is usable — an
 * account that can hold the coin, some of the coin in it, and permission for the app's own agent to
 * move it — and every one of them was making the member run a SECOND ceremony to get the third.
 * Declaring the currency here means the member approves all three once, in the connect they were
 * already making, and the next app to want this writes a registry entry rather than a code path.
 *
 * WHAT IS DECLARED HERE AND WHAT IS DECLARED IN `paymentConfig`. The coin and the opening balance are
 * this app's currency and live here. The CAPS and the collecting account are a payment and live in
 * `paymentConfig`, which already carries exactly those and already has a ceremony that mints them —
 * so the spend grant is the existing payment mandate (`issuePaymentDelegation`), moved to the first
 * connect, not a second grant path beside it.
 *
 * THE ONE INVARIANT: `asset` here and `paymentConfig.asset` MUST be the same token. An app whose
 * registry entry disagrees with itself about which coin it deals in is a misconfiguration, and the
 * Home treats it as one — the whole capability switches OFF and says so, rather than opening an
 * account for one token and minting a mandate over another. (`memberCurrencyPlan` in
 * `lib/new-member.ts` is where that is enforced, and it is tested against the live registry.)
 *
 * EVERY FIELD BUT `asset` AND `name` IS OPTIONAL, and every omission means "don't".
 */
export interface MemberCurrency {
  /** Optional seed-only test chain. This mode cannot create a payment leg or a spend grant. */
  faucet_only_chain?: number;
  /** With a spend mandate this MUST equal `paymentConfig.asset` (see above); a
   *  disagreement, a missing `paymentConfig`, the zero address or anything that is not a 20-byte hex
   *  address all switch the capability off rather than guessing. */
  asset: `0x${string}`;
  /** What the member is told they have — "Sheqel". BRANDABLE, so it is config and never a literal in
   *  a component: the next app's coin is called something else and no code should have to change. */
  name: string;
  /** The plural, when it is not `name` + "s" ("Sheqels" is fine; "Pence" is not). */
  plural?: string;
  /** Atomic-unit decimals of `asset` — how `initial_amount` and the caps become the figures a person
   *  reads. Declared rather than read from the token because this is a CURATED registry and a display
   *  string should not depend on a network round trip that can fail mid-sign-up. */
  decimals: number;
  /** Atomic units placed in a member's account when it holds NONE of this coin. Omit for no seeding —
   *  the account is opened empty and the app funds it however it likes.
   *
   *  ONLY EVER PLAY MONEY. The Home can put coin in an account only by MINTING it, which is possible
   *  at all only for a token anyone may mint. So seeding requires `faucet: true` below AND the Home
   *  proving on chain that the token really is open-mint before it tries. A real asset fails both and
   *  the Home refuses loudly rather than half-doing it. */
  initial_amount?: string;
  /** THE APP SAYING, OUT LOUD AND IN A CURATED FILE, THAT THIS COIN IS PLAY MONEY — an ERC-20 with a
   *  permissionless `mint(address,uint256)`, deployed for a demo. It is a declaration of intent, not
   *  a proof: the Home also simulates the mint on chain and refuses if it reverts. Both must hold.
   *  Without this, `initial_amount` is ignored and the account is opened empty. */
  faucet?: boolean;
  /** Mint the `paymentConfig` mandate in THIS connect, so the app's service agent can move the
   *  member's coin without sending them through a second ceremony.
   *
   *  It rides the plain sign-in the member is already making, on the SAME credential and in the SAME
   *  signature batch as the site grant, and it moves no money — it is a ceiling, and the app spends
   *  against it later. The delegate is `paymentConfig.redeemer ?? payee`, the caps are
   *  `paymentConfig`'s, and all of it is disclosed at consent (`withCurrencyConsent`). Omit and the
   *  app keeps whatever payment ceremony it runs today. */
  spend_grant?: boolean;
}

/** Human-readable consent disclosure for a delegation template. The caveats themselves are
 *  contract-enforced (spec 230); this is the presentational can/cannot shown at consent. */
export interface DelegationTemplate {
  canDo: string[];
  /** Required, ≥1 — honest disclosure. <ConsentSheet> throws in dev if empty. */
  cannotDo: string[];
  /** Drives "Permission expires in N days" (omit → "ongoing until you revoke"). */
  expiryDays?: number;
}

/** An agent kind the Portal lets the user manage. Person is live; others preview. */
export interface ManageableAgent {
  id: 'person' | 'organization' | 'treasury' | 'data-source';
  label: string;
  blurb: string;
  status: 'live' | 'soon';
  /** The stewardship verb for this kind ("oversee" | "manage" | "protect"). */
  verb?: string;
}

/** Tokenized copy for the Experience Layer. {name} = the user's name; {app} = relying app. */
export interface WhiteLabelCopy {
  // Arrival into the Home — belonging + ownership, not a login page.
  arrivalTitle: string;
  arrivalBody: string;
  // Onboarding overview (lists the value steps up front).
  overviewTitle: string;
  // Value step ① — your own Portal (deploy the person SA).
  portalStepTitle: string;
  portalStepValue: string;
  // The CREATE-passkey CTA (gesture 1 — mint the key; passkey path only).
  portalStepCreateCta: string;
  // The APPROVE-setup CTA (gesture 2 — use the key just made to deploy + claim; passkey path only).
  portalStepCta: string;
  portalStepBusy: string;
  portalStepReceipt: string;
  // Receipt shown right after the passkey is CREATED, before the approve step (passkey path only).
  portalKeyCreatedReceiptTitle: string;
  portalKeyCreatedReceiptBody: string;
  // Value step ② — your place in the community (claim the name; batched with ①).
  communityStepTitle: string;
  communityStepValue: string;
  communityStepReceipt: string;
  // Value step ③ — access for the relying app (scoped delegation).
  authorizeStepTitle: string;
  authorizeStepValue: string;
  authorizeStepCta: string;
  authorizeStepBusy: string;
  authorizeStepReceipt: string;
  // Portal (signed-in).
  portalTitle: string;
  portalWelcome: string;
  portalYouLabel: string;
  portalManageHeading: string;
}

export interface WhiteLabelConfig {
  /** Stable id of this white-label (e.g. 'faith-impact'). */
  id: string;
  brand: {
    /** Short platform/community brand, e.g. "Impact". */
    name: string;
    /** Community noun, e.g. "Impact community". */
    community: string;
    tagline: string;
  };
  /** Deployment domains — sourced from lib/domain.ts (the ADR-0021 single source). */
  domains: { connect: string; a2a: string; nameParent: string };
  /**
   * The Home's footer: where this Home's substrate, its ontologies and its maker live. Rendered under every
   * portal section and under the sign-in card; a deployment sets `NEXT_PUBLIC_FOOTER_LINKS` (JSON array of
   * `{ label, href }`) to replace the defaults. Cross-links, never a menu: nothing here is a route of the Home.
   */
  footer: {
    /** The one-line credit before the links, e.g. "Built on Agentic Primitives". */
    credit: string;
    links: ReadonlyArray<{ label: string; href: string; /** rel for an outbound link; defaults to noopener. */ rel?: string }>;
  };
  onboarding: {
    credentialMethods: Array<'passkey' | 'wallet' | 'google' | 'youversion' | 'email' | 'phone'>;
  };
  /** Which Portal surfaces are enabled for this deployment. */
  services: { devices: boolean; connectedApps: boolean };
  /** The "agents you manage" grid in the Portal. */
  manageableAgents: ManageableAgent[];
  /** Relying apps (the configured OIDC client registry). */
  /** Spec 445 §16 — the apps a sign-out walks through, by Home origin, as full `/sso-logout` URLs. Each is a top-level navigation, so
   *  an app that does not send the person back strands them there, signed out, on a page they were not using. So this is a list of
   *  apps VERIFIED to return to that Home, not every registered app. `tests/e2e-sso/logout-chain.spec.ts` checks it against the live apps. */
  frontChannelLogout?: Record<string, readonly string[]>;
  relyingApps: RelyingApp[];
  /** Consent disclosure per delegation template (the human-readable can/cannot at consent). */
  delegationTemplates: Record<string, DelegationTemplate>;
  copy: WhiteLabelCopy;
}
