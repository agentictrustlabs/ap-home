// THE ESTATE BUILDER'S PART OF ESTATE MEMBERSHIP (docs/runbooks/connect-credential-acts.md). Offline only: it names
// this estate's private Workers and stages their bindings in the estate's own env blocks. It installs nothing, holds
// no caller and writes no secret: every token and reader address is a Worker secret the operator sets, and its value
// never enters a file in this tree.
//
// Ring 0 spec 465 §6.2.3: the issuer's host and its publication clock run INSIDE the estate's vault Worker, as a
// private entrypoint and a Durable Object. There is no separate issuer Worker and no process on the operator's VM.
//
//   runtime  ESTATE_MEMBERSHIP_ISSUER → <estate>-vault, entrypoint EstateMembershipHost
//                                        (apps/vault/src/estate-issuer-worker.ts)
//   runtime  ESTATE_MEMBERSHIP_TRUST  → <estate>-membership-trust
//                                        (apps/agent-runtime/src/estate-membership-trust-worker.ts)
//   vault    ISSUER_CLOCK (Durable Object IssuerPublicationClock) · TOWN_FINALITY · MEMBERSHIP_ACCREDITATION ·
//            ISSUER_SENDER · ESTATE_ISSUER_HOST · COMMONS_FINALITY_URL · ISSUER_OBSERVER_URL   (stageIssuerHost)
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
export const membershipServices = (estate: string, vault = estate + '-vault') => {
  requireThat(ID.test(estate) && /^[a-z0-9-]{1,63}$/.test(vault), 'invalid_estate');
  return { ESTATE_MEMBERSHIP_ISSUER: vault, ESTATE_MEMBERSHIP_TRUST: estate + '-membership-trust' } as const;
};
const own = (source: string, estate: string) => {
  const sections = source.split(/(?=^\s*\[{1,2}env\.)/m);
  requireThat(sections.filter((s) => s.trimStart().startsWith('[env.' + estate + ']')).length === 1 &&
    sections.filter((s) => s.trimStart().startsWith('[env.' + estate + '.vars]')).length === 1, 'ambiguous_runtime_config');
  return sections;
};
const bindingOf = (sections: string[], estate: string, key: 'binding' | 'name', value: string) =>
  sections.filter((s) => s.trimStart().startsWith('[[env.' + estate + '.') &&
    new RegExp('^\\s*' + key + '\\s*=\\s*[\'"]' + value + '[\'"]', 'm').test(s));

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
    requireThat(bound.length === 0 || (bound.length === 1 && bound[0]!.trim() === want), 'conflicting_membership_service');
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
}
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
    !text.includes("'") && !/"d"\s*:|Bearer |eyJ[A-Za-z0-9_-]{10,}\./.test(text), 'invalid_issuer_host');
  let sections = own(source, estate);
  let toml = source;
  const append = (block: string) => { toml = toml.trimEnd() + '\n\n' + block + '\n'; };

  const vars: [string, string][] = [['ESTATE_ISSUER_HOST', "'" + text + "'"], ['COMMONS_FINALITY_URL', '"' + input.commonsFinalityUrl + '"'], ['ISSUER_OBSERVER_URL', '"' + input.observerUrl + '"']];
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
  requireThat(bound.length === 0 || (bound.length === 1 && bound[0]!.trim() === object), 'conflicting_issuer_clock');
  if (!bound.length) append(object);

  const migrations = sections.filter((s) => s.trimStart().startsWith('[[env.' + estate + '.migrations]]'));
  if (!migrations.some((m) => m.includes('"' + ISSUER_CLOCK.className + '"'))) {
    const tags = migrations.map((m) => /^\s*tag\s*=\s*"v(\d+)"/m.exec(m)?.[1]);
    requireThat(tags.every(Boolean) && tags.every((t, i) => Number(t) === i + 1), 'unreadable_migrations');
    append('[[env.' + estate + '.migrations]]\ntag = "v' + (tags.length + 1) + '"\nnew_sqlite_classes = ["' + ISSUER_CLOCK.className + '"]');
  }

  sections = own(toml, estate);
  for (const [binding, service] of [['TOWN_FINALITY', input.townFinalityService], ['MEMBERSHIP_ACCREDITATION', input.accreditationService], ['ISSUER_SENDER', input.senderService]] as const) {
    const want = '[[env.' + estate + '.services]]\nbinding = "' + binding + '"\nservice = "' + service + '"';
    const had = bindingOf(sections, estate, 'binding', binding);
    requireThat(had.length === 0 || (had.length === 1 && had[0]!.trim() === want), 'conflicting_issuer_host_service');
    if (!had.length) append(want);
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
