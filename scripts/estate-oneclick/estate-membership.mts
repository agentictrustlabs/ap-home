// THE ESTATE BUILDER'S PART OF ESTATE MEMBERSHIP (docs/runbooks/connect-credential-acts.md). Offline only: it names
// this estate's private Workers and stages their bindings in the estate's own env blocks. It installs nothing, holds
// no caller and writes no secret: every token and reader address is a Worker secret the operator sets, and its value
// never enters a file in this tree.
//
// Ring 0 spec 465 §6.2.3: the issuer's host and its publication clock run INSIDE the estate's vault Worker, as a
// private entrypoint and a Durable Object. There is no separate issuer Worker. The four status signatures of a
// publication are made on the operator's host, by the estate station's publication process (loopback 8799), which
// the vault reaches over a private VPC service. The vault holds no key-service token for a list or a revision.
//
//   runtime  ESTATE_MEMBERSHIP_ISSUER → <estate>-vault, entrypoint EstateMembershipHost
//                                        (apps/vault/src/estate-issuer-worker.ts)
//   runtime  ESTATE_MEMBERSHIP_TRUST  → <estate>-membership-trust
//                                        (apps/agent-runtime/src/estate-membership-trust-worker.ts)
//                                        a private Worker of its own, deployed by the `issuer-host` step from
//                                        `membershipTrustWorkerConfig`; it binds the town's accreditation resolver
//                                        (`MEMBERSHIP_ACCREDITATION`, `resolve(question)`) and nothing else
//   vault    ISSUER_CLOCK (Durable Object IssuerPublicationClock) · TOWN_FINALITY · MEMBERSHIP_ACCREDITATION ·
//            ISSUER_SENDER · ESTATE_ISSUER_HOST · COMMONS_FINALITY_URL · ISSUER_OBSERVER_URL   (stageIssuerHost)
//            and, when the estate publishes its own lists: ESTATE_ISSUER_RECORD · ISSUER_REVISION ·
//            ESTATE_PUBLICATION (a VPC service: the estate station's publication process)
//   runtime  ISSUER_SENDER (var: the sender's pins) · TOWN_FINALITY · ISSUER_PUBLISHED → <estate>-vault, entrypoint
//            IssuerPublicStatus                                                         (stageIssuerRuntime)
//
// The settings are never copied from a sibling estate (env-blocks.mts drops them) and never taken from an override.
const ID = /^[a-z][a-z0-9-]{1,30}$/;
const HEX32 = /^0x(?!0{64}$)[0-9a-f]{64}$/;
function requireThat(ok: unknown, why: string): asserts ok { if (!ok) throw Error(why); }

export const MEMBERSHIP_BINDINGS = ['ESTATE_MEMBERSHIP_ISSUER', 'ESTATE_MEMBERSHIP_TRUST'] as const;
/** The Worker secret the operator sets on the runtime; it is this ceremony's own caller and opens nothing else. */
export const MEMBERSHIP_CALLER_SECRET = 'ESTATE_MEMBERSHIP_ISSUER_TOKEN';
/** The vault Worker's private entrypoint the runtime's issuer binding names. */
export const ISSUER_HOST_ENTRYPOINT = 'EstateMembershipHost';
export const ISSUER_CLOCK = { binding: 'ISSUER_CLOCK', className: 'IssuerPublicationClock' } as const;
/** Worker secrets the operator sets on the VAULT for the issuer host. Named here; no value is ever staged. */
export const ISSUER_HOST_SECRETS = ['COMMONS_RPC_URL'] as const;
/** The runtime's private entrypoint that sends the issuer agent's status commitment, and the vault's token for it. */
export const ISSUER_SENDER_ENTRYPOINT = 'IssuerSender';
export const ISSUER_SENDER_SECRET = 'ISSUER_SENDER_TOKEN';
/** The vault's private entrypoint the runtime serves the public status documents from. */
export const ISSUER_PUBLISHED = { binding: 'ISSUER_PUBLISHED', entrypoint: 'IssuerPublicStatus' } as const;
/** The one Worker secret on the VAULT for the list publisher: this estate's caller token for the estate station's
 *  publication process. No key-service token: the status keys are reached only from the operator's host. */
export const LIST_PUBLISHER_SECRETS = ['ESTATE_PUBLICATION_TOKEN'] as const;
export const ESTATE_PUBLICATION_BINDING = 'ESTATE_PUBLICATION';
/** The vault's setting that says the publisher binding is the estate's signer Worker (apps/vault estate-issuer-worker.ts). */
export const ESTATE_SIGNING_VAR = 'ESTATE_SIGNING';
export type PublicationRoute = { station: string; direct?: undefined } | { direct: string; station?: undefined };
const publicationBinding = (estate: string, to: PublicationRoute) => to.direct === undefined
  ? '[[env.' + estate + '.vpc_services]]\nbinding = "' + ESTATE_PUBLICATION_BINDING + '"\nservice_id = "' + to.station + '"'
  : '[[env.' + estate + '.services]]\nbinding = "' + ESTATE_PUBLICATION_BINDING + '"\nservice = "' + to.direct + '"';
export const membershipServices = (estate: string, vault = estate + '-vault') => {
  requireThat(ID.test(estate) && /^[a-z0-9-]{1,63}$/.test(vault), 'invalid_estate');
  return { ESTATE_MEMBERSHIP_ISSUER: vault, ESTATE_MEMBERSHIP_TRUST: estate + '-membership-trust' } as const;
};
/** One settings block without the comment lines that follow it: they head the NEXT estate's block, not this one. */
export const bareBlock = (block: string): string => block.replace(/(?:\n[ \t]*(?:#[^\n]*)?)+$/, '').trim();

const own = (source: string, estate: string) => {
  const sections = source.split(/(?=^\s*\[{1,2}env\.)/m);
  requireThat(sections.filter((s) => s.trimStart().startsWith('[env.' + estate + ']')).length === 1 &&
    sections.filter((s) => s.trimStart().startsWith('[env.' + estate + '.vars]')).length === 1, 'ambiguous_runtime_config');
  return sections;
};
const bindingOf = (sections: string[], estate: string, key: 'binding' | 'name', value: string) =>
  sections.filter((s) => s.trimStart().startsWith('[[env.' + estate + '.') &&
    new RegExp('^\\s*' + key + '\\s*=\\s*[\'"]' + value + '[\'"]', 'm').test(s));

/** The initial direct route is only for a vault without a host or a publication route. */
export function issuerHostConfigured(source: string, estate: string): boolean {
  requireThat(ID.test(estate), 'invalid_estate');
  const sections = own(source, estate);
  const vars = sections.find((s) => s.trimStart().startsWith('[env.' + estate + '.vars]'))!;
  return bindingOf(sections, estate, 'binding', ESTATE_PUBLICATION_BINDING).length > 0 ||
    /^\s*(?:ESTATE_SIGNING|ESTATE_ISSUER_HOST|ESTATE_ISSUER_RECORD|ISSUER_REVISION)\s*=/m.test(vars);
}

/** Add the two bindings to this estate's runtime block. Idempotent; a binding that names another service (the retired
 *  `<estate>-membership-issuer` relay included) stops the build: the operator removes it, the builder never rewrites. */
export function stageMembershipBindings(source: string, estate: string, vault?: string) {
  const services = membershipServices(estate, vault);
  const sections = own(source, estate);
  let toml = source;
  for (const binding of MEMBERSHIP_BINDINGS) {
    const want = '[[env.' + estate + '.services]]\nbinding = "' + binding + '"\nservice = "' + services[binding] + '"' +
      (binding === 'ESTATE_MEMBERSHIP_ISSUER' ? '\nentrypoint = "' + ISSUER_HOST_ENTRYPOINT + '"' : '');
    const bound = bindingOf(sections, estate, 'binding', binding);
    requireThat(bound.length === 0 || (bound.length === 1 && bareBlock(bound[0]!) === want), 'conflicting_membership_service');
    if (bound.length === 0) toml = toml.trimEnd() + '\n\n' + want + '\n';
  }
  return toml;
}

export interface IssuerHostInput {
  estate: string;
  /** The `ESTATE_ISSUER_HOST` pins (apps/vault/src/estate-issuer-composition.ts `EstateIssuerPins`): public values and
   *  token DIGESTS only. The vault parses and refuses them at first use; this step checks they hold no secret shape. */
  pins: Record<string, unknown>;
  /** The town's finality Worker, on the same account (service binding `verifiedHead()`). */
  townFinalityService: string;
  /** The federation's finality reader for AP Commons, over HTTPS: `GET <url>/v1/head`. */
  commonsFinalityUrl: string;
  /** The federation's observer, over HTTPS: `POST <url>/v1/observe` and `/v1/observation`. */
  observerUrl: string;
  /** The Worker whose default entrypoint answers `resolve(question)` with Core's accreditation walk. */
  accreditationService: string;
  /** The Worker that sends the issuer agent's own operation: `send({ sender, to, data, nonce })`. */
  senderService: string;
  /** This estate's vault Worker by its real name; `<estate>-vault` where the estate was built by the one-click builder. */
  vaultService?: string;
  /** Set when the sender is a named entrypoint of that Worker (the estate runtime's `IssuerSender`). */
  senderEntrypoint?: string;
  /**
   * The list publisher (apps/vault/src/issuer-list-publisher.ts). Absent, the vault publishes no lists. All public:
   * the issuer's record (the runtime's `ISSUER` value, status mode `vault`), the revision key's public pins, and the
   * id of the VPC service that reaches the estate station's publication process on the operator's host.
   */
  publisher?: { record: Record<string, unknown>; revision: { keyId: string; publicKeyJwk: Record<string, unknown> } } &
    /** Exactly one: the station's VPC service, or (the direct arrangement) the estate's signer Worker. */
    ({ publicationVpcServiceId: string; signerService?: undefined } | { signerService: string; publicationVpcServiceId?: undefined });
}
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const noSecret = (text: string) => !text.includes("'") && !/"d"\s*:|Bearer |eyJ[A-Za-z0-9_-]{10,}\./.test(text);
const httpsOrigin = (u: unknown) => typeof u === 'string' && u.startsWith('https://') && new URL(u).origin === u;

/**
 * Stage the issuer host in this estate's VAULT block: the clock's Durable Object and its migration, three private
 * service bindings and three public vars. Generated output only, and only this estate's block. Idempotent; a binding,
 * var or class that is already there with another value stops the build.
 *
 * The migration is additive (`new_sqlite_classes`), under the next tag after the block's last one. `ISSUER_ENROLMENT`
 * is never staged: it is a final switch the operator opens for the enrolment and removes afterwards.
 */
export function stageIssuerHost(source: string, input: IssuerHostInput) {
  const { estate } = input;
  requireThat(ID.test(estate), 'invalid_estate');
  const text = JSON.stringify(input.pins);
  requireThat(input.pins?.estate === estate && [input.townFinalityService, input.accreditationService, input.senderService].every((n) => /^[a-z0-9-]{1,63}$/.test(n)) &&
    new Set([input.townFinalityService, input.accreditationService, input.senderService]).size === 3 &&
    httpsOrigin(input.commonsFinalityUrl) && httpsOrigin(input.observerUrl) && input.commonsFinalityUrl !== input.observerUrl &&
    // TOML literal string: no single quote. And nothing shaped like a bearer token or a private key.
    noSecret(text) && (input.senderEntrypoint === undefined || /^[A-Za-z][A-Za-z0-9]{1,63}$/.test(input.senderEntrypoint)), 'invalid_issuer_host');
  const publisher = input.publisher;
  const record = publisher ? JSON.stringify(publisher.record) : '', revision = publisher ? JSON.stringify(publisher.revision) : '';
  if (publisher) {
    const jwk = publisher.revision?.publicKeyJwk;
    requireThat(publisher.record?.['type'] === 'ap.estate-issuer.v1' && publisher.record['statusMode'] === 'vault' &&
      String(publisher.record['agent']).toLowerCase() === input.pins['issuer'] && publisher.record['chainId'] === input.pins['chainId'] &&
      Object.keys(publisher.revision).sort().join() === 'keyId,publicKeyJwk' &&
      /^issuer-publication:[A-Za-z0-9._:-]{1,190}$/.test(publisher.revision.keyId) && !!jwk && Object.keys(jwk).sort().join() === 'crv,kty,x,y' &&
      (publisher.signerService === undefined ? UUID.test(publisher.publicationVpcServiceId ?? '') : publisher.publicationVpcServiceId === undefined && /^[a-z0-9-]{1,63}$/.test(publisher.signerService)) &&
      noSecret(record) && noSecret(revision), 'invalid_list_publisher');
  }
  let sections = own(source, estate);
  let toml = source;
  const append = (block: string) => { toml = toml.trimEnd() + '\n\n' + block + '\n'; };

  const vars: [string, string][] = [['ESTATE_ISSUER_HOST', "'" + text + "'"], ['COMMONS_FINALITY_URL', '"' + input.commonsFinalityUrl + '"'], ['ISSUER_OBSERVER_URL', '"' + input.observerUrl + '"'],
    ...(publisher ? [['ESTATE_ISSUER_RECORD', "'" + record + "'"], ['ISSUER_REVISION', "'" + revision + "'"]] as [string, string][] : []),
    ...(publisher?.signerService ? [[ESTATE_SIGNING_VAR, '"direct"']] as [string, string][] : [])];
  // The setting and the binding are one arrangement: a block that says direct while the station is staged stops here.
  requireThat(!!publisher?.signerService || !new RegExp('^\\s*' + ESTATE_SIGNING_VAR + '\\s*=', 'm').test(own(source, estate).find((s) => s.trimStart().startsWith('[env.' + estate + '.vars]'))!), 'conflicting_issuer_host_setting');
  const table = sections.find((s) => s.trimStart().startsWith('[env.' + estate + '.vars]'))!;
  let stamped = table.trimEnd();
  for (const [key, value] of vars) {
    const line = new RegExp('^\\s*' + key + '\\s*=\\s*(.*)$', 'm').exec(table);
    requireThat(!line || line[1]!.trim() === value, 'conflicting_issuer_host_setting');
    if (!line) stamped += '\n' + key + ' = ' + value;
  }
  if (stamped !== table.trimEnd()) toml = toml.replace(table, () => stamped + '\n\n');
  requireThat(!/^\s*ISSUER_ENROLMENT\s*=/m.test(table), 'enrolment_switch_is_the_operators');

  const object = '[[env.' + estate + '.durable_objects.bindings]]\nname = "' + ISSUER_CLOCK.binding + '"\nclass_name = "' + ISSUER_CLOCK.className + '"';
  const bound = bindingOf(sections, estate, 'name', ISSUER_CLOCK.binding);
  requireThat(bound.length === 0 || (bound.length === 1 && bareBlock(bound[0]!) === object), 'conflicting_issuer_clock');
  if (!bound.length) append(object);

  const migrations = sections.filter((s) => s.trimStart().startsWith('[[env.' + estate + '.migrations]]'));
  if (!migrations.some((m) => m.includes('"' + ISSUER_CLOCK.className + '"'))) {
    const tags = migrations.map((m) => /^\s*tag\s*=\s*"v(\d+)"/m.exec(m)?.[1]);
    requireThat(tags.every(Boolean) && tags.every((t, i) => Number(t) === i + 1), 'unreadable_migrations');
    append('[[env.' + estate + '.migrations]]\ntag = "v' + (tags.length + 1) + '"\nnew_sqlite_classes = ["' + ISSUER_CLOCK.className + '"]');
  }

  sections = own(toml, estate);
  // ISSUER_PLACED is this vault Worker again, by its default fetch: the only handler its placement moves (466 L50).
  for (const [binding, service] of [['ISSUER_PLACED', input.vaultService ?? estate + '-vault'], ['TOWN_FINALITY', input.townFinalityService], ['MEMBERSHIP_ACCREDITATION', input.accreditationService], ['ISSUER_SENDER', input.senderService]] as const) {
    const want = '[[env.' + estate + '.services]]\nbinding = "' + binding + '"\nservice = "' + service + '"' +
      (binding === 'ISSUER_SENDER' && input.senderEntrypoint ? '\nentrypoint = "' + input.senderEntrypoint + '"' : '');
    const had = bindingOf(sections, estate, 'binding', binding);
    requireThat(had.length === 0 || (had.length === 1 && bareBlock(had[0]!) === want), 'conflicting_issuer_host_service');
    if (!had.length) append(want);
  }
  if (publisher) {
    const want = publicationBinding(estate, publisher.signerService === undefined ? { station: publisher.publicationVpcServiceId! } : { direct: publisher.signerService });
    const had = bindingOf(sections, estate, 'binding', ESTATE_PUBLICATION_BINDING);
    requireThat(had.length === 0 || (had.length === 1 && bareBlock(had[0]!) === want), 'conflicting_issuer_host_service');
    if (!had.length) append(want);
  }
  return toml;
}

export interface IssuerRuntimeInput {
  estate: string;
  /** The name in the signed badge, shared with the vault's issuer host. */
  estateName: string;
  /** The sender's pins (apps/agent-runtime/src/issuer-sender.ts `IssuerSenderPins`): public values and one digest. */
  senderPins: Record<string, unknown>;
  townFinalityService: string;
  /** This estate's vault Worker. Default `<estate>-vault`. */
  vault?: string;
  /** Bind the vault's public status documents (`ISSUER_PUBLISHED`). Only for an estate whose vault publishes lists. */
  published: boolean;
}

/**
 * Stage the issuer's part of this estate's RUNTIME block: the sender's pins, the town's finality service, and the
 * binding the public status documents are served from. Idempotent; a different value already there stops the build.
 * With `published`, the runtime must hold no status binding of its own, or it answers
 * `conflicting_publication_bindings`.
 */
export function stageIssuerRuntime(source: string, input: IssuerRuntimeInput) {
  const { estate } = input;
  const vault = input.vault ?? estate + '-vault';
  const text = JSON.stringify(input.senderPins);
  requireThat(ID.test(estate) && /^[a-z0-9-]{1,63}$/.test(vault) && /^[a-z0-9-]{1,63}$/.test(input.townFinalityService) && vault !== input.townFinalityService &&
    Object.keys(input.senderPins).sort().join() === 'callerSha256,chainId,entryPoint,issuer,predicate,resolver,townEpoch' &&
    /^[0-9a-f]{64}$/.test(String(input.senderPins['callerSha256'])) && noSecret(text), 'invalid_issuer_runtime');
  let sections = own(source, estate);
  let toml = source;
  const table = sections.find((s) => s.trimStart().startsWith('[env.' + estate + '.vars]'))!;
  // The runtime reconstructs the Open Badge signed through the authority. Its issuer, name and description
  // must match the vault's approved document byte for byte. The runtime falls back to the ID only for that name.
  const name = input.estateName;
  requireThat(typeof name === 'string' && !!name && name.trim() === name && !/[\x00-\x1f\x7f]/.test(name) && noSecret(name), 'invalid_issuer_runtime_name');
  const existing = /^\s*ESTATE_NAME\s*=\s*(.+)$/m.exec(table);
  requireThat(!existing || [JSON.stringify(name), "'" + name + "'"].includes(existing[1]!.trim()), 'conflicting_issuer_runtime_name');
  const line = /^\s*ISSUER_SENDER\s*=\s*(.*)$/m.exec(table);
  requireThat(!line || line[1]!.trim() === "'" + text + "'", 'conflicting_issuer_runtime_setting');
  const additions = [
    ...(!existing && name !== estate ? ["ESTATE_NAME = '" + name + "'"] : []),
    ...(!line ? ["ISSUER_SENDER = '" + text + "'"] : []),
  ];
  if (additions.length) toml = toml.replace(table, () => table.trimEnd() + '\n' + additions.join('\n') + '\n\n');
  sections = own(toml, estate);
  const wanted: [string, string][] = [['TOWN_FINALITY', 'service = "' + input.townFinalityService + '"'],
    ...(input.published ? [[ISSUER_PUBLISHED.binding, 'service = "' + vault + '"\nentrypoint = "' + ISSUER_PUBLISHED.entrypoint + '"']] as [string, string][] : [])];
  for (const [binding, target] of wanted) {
    const want = '[[env.' + estate + '.services]]\nbinding = "' + binding + '"\n' + target;
    const had = bindingOf(sections, estate, 'binding', binding);
    requireThat(had.length === 0 || (had.length === 1 && bareBlock(had[0]!) === want), 'conflicting_issuer_runtime_service');
    if (!had.length) toml = toml.trimEnd() + '\n\n' + want + '\n';
  }
  return toml;
}

/** The trust reader's configuration: no route, no workers.dev or preview host, and only private bindings. The issuer
 *  host has no configuration of its own: it is the vault Worker (see `stageIssuerHost`). */
export function membershipWorkerConfigs(input: { estate: string; runtime: string; accreditationService: string;
  vars: Record<'CHAIN_ID' | 'BROKER_ISS' | 'ISSUER', string>; trustPins: { accreditation: { uid: string; chainId: number }; rootDigest: string } }) {
  const services = membershipServices(input.estate);
  const { accreditation, rootDigest } = input.trustPins;
  requireThat(/^[a-z0-9-]{1,63}$/.test(input.accreditationService) &&
    ![input.runtime, ...Object.values(services)].includes(input.accreditationService) &&
    HEX32.test(rootDigest) && HEX32.test(accreditation?.uid) && Number.isSafeInteger(accreditation.chainId) && accreditation.chainId > 0 &&
    /^[1-9][0-9]*$/.test(input.vars.CHAIN_ID) && input.vars.BROKER_ISS.startsWith('https://') && !!input.vars.ISSUER, 'invalid_membership_installation');
  const closed = { compatibility_date: '2026-06-01', compatibility_flags: ['nodejs_compat'], workers_dev: false, preview_urls: false, routes: [] as string[] };
  return {
    trust: { name: services.ESTATE_MEMBERSHIP_TRUST, main: './apps/agent-runtime/src/estate-membership-trust-worker.ts', ...closed,
      vars: { CHAIN_ID: input.vars.CHAIN_ID, BROKER_ISS: input.vars.BROKER_ISS, ISSUER: input.vars.ISSUER,
        ESTATE_MEMBERSHIP_TRUST_PINS: JSON.stringify({ accreditation: { uid: accreditation.uid, chainId: accreditation.chainId }, rootDigest }) },
      services: [{ binding: 'MEMBERSHIP_ACCREDITATION', service: input.accreditationService }] },
  };
}

/** The trust reader's generated settings file, beside the runtime's sources (the approver's and the authority's are there too). */
export const membershipTrustFile = (estate: string) => { requireThat(ID.test(estate), 'invalid_estate'); return 'apps/agent-runtime/wrangler.' + estate + '-membership-trust.toml'; };

/**
 * The trust reader's settings file, whole: `membershipWorkerConfigs().trust` as the TOML `wrangler deploy -c` reads.
 * Public values only, and no secret: the Worker reads no chain and calls no key service. Its one binding is the town's
 * accreditation resolver, by the service name the operator pinned; it has no route and no workers.dev or preview host,
 * so only this estate's runtime (`ESTATE_MEMBERSHIP_TRUST`) reaches it.
 */
export function membershipTrustWorkerConfig(input: Parameters<typeof membershipWorkerConfigs>[0]): string {
  const { trust } = membershipWorkerConfigs(input);
  requireThat(/^[a-z0-9-]{1,63}$/.test(input.runtime), 'invalid_membership_installation');
  // The issuer must be the declared record, for this chain: the Worker refuses anything else at its first request.
  let issuer: { type?: unknown; chainId?: unknown; agent?: unknown };
  try { issuer = JSON.parse(input.vars.ISSUER) as typeof issuer; } catch { throw Error('invalid_membership_installation'); }
  requireThat(issuer?.type === 'ap.estate-issuer.v1' && String(issuer.chainId) === input.vars.CHAIN_ID && /^0x[0-9a-fA-F]{40}$/.test(String(issuer.agent)) &&
    new URL(input.vars.BROKER_ISS).origin === input.vars.BROKER_ISS, 'invalid_membership_installation');
  const line = (key: string, value: string) => {
    requireThat(!/[\n\r]/.test(value) && noSecret(value), 'invalid_membership_installation');
    return value.includes('"') || value.includes('\\') ? key + " = '" + value + "'" : key + ' = "' + value + '"';
  };
  return [
    '# GENERATED by scripts/estate-oneclick/run.mts --only issuer-host for ' + input.estate + '. Do not edit: run the step again.',
    '# The estate\'s membership trust reader: src/estate-membership-trust-worker.ts. Private: no route, no workers.dev host.',
    '# Only ' + input.runtime + ' binds it (ESTATE_MEMBERSHIP_TRUST). It asks the town\'s accreditation resolver and holds no secret.',
    'name = "' + trust.name + '"', 'main = "src/estate-membership-trust-worker.ts"', 'compatibility_date = "' + trust.compatibility_date + '"',
    'compatibility_flags = [' + trust.compatibility_flags.map((f) => '"' + f + '"').join(', ') + ']',
    'workers_dev = false', 'preview_urls = false', 'routes = []', '',
    '[vars]', ...Object.entries(trust.vars).map(([k, v]) => line(k, v)), '',
    ...trust.services.flatMap((b) => ['[[services]]', 'binding = "' + b.binding + '"', 'service = "' + b.service + '"', '']),
  ].join('\n');
}

/**
 * MOVE the vault's list publisher between the two arrangements, in this estate's block only: the one
 * `ESTATE_PUBLICATION` binding is replaced (the station's VPC service, or the estate's signer Worker) and
 * `ESTATE_SIGNING` is set or removed with it. This is the one place a binding is rewritten, and only by the
 * `signing-route` step. It refuses a block with no publisher binding, or more than one. Idempotent.
 */
export function routeIssuerPublication(source: string, estate: string, to: PublicationRoute): string {
  requireThat(ID.test(estate) && (to.direct === undefined ? UUID.test(to.station ?? '') : to.station === undefined && /^[a-z0-9-]{1,63}$/.test(to.direct)), 'invalid_publication_route');
  const sections = own(source, estate);
  const had = bindingOf(sections, estate, 'binding', ESTATE_PUBLICATION_BINDING);
  requireThat(had.length === 1 && /^\s*\[\[env\.[a-z0-9-]+\.(vpc_services|services)\]\]/.test(had[0]!), 'no_list_publisher_to_move');
  const table = sections.find((s) => s.trimStart().startsWith('[env.' + estate + '.vars]'))!;
  const setting = new RegExp('^[ \\t]*' + ESTATE_SIGNING_VAR + '[ \\t]*=.*\\n?', 'm');
  // The table and the binding keep their own trailing space, so a move there and back leaves the file as it was.
  const vars = to.direct === undefined ? table.replace(setting, '') : setting.test(table) ? table.replace(setting, ESTATE_SIGNING_VAR + ' = "direct"\n') : table.replace(/\s*$/, (end) => '\n' + ESTATE_SIGNING_VAR + ' = "direct"' + (end || '\n'));
  const want = publicationBinding(estate, to);
  return sections.map((s) => s === table ? vars : s === had[0] ? want + (/\s*$/.exec(s)![0] || '\n') : s).join('');
}
