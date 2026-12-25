// THE ESTATE BUILDER'S PART OF ESTATE MEMBERSHIP (docs/runbooks/connect-credential-acts.md). Offline only: it names
// this estate's two private Workers and stages the runtime's two service bindings in its own env block. It installs
// nothing, holds no caller and writes no secret: `ESTATE_MEMBERSHIP_ISSUER_TOKEN` is a Worker secret the operator
// sets, and its value never enters a file in this tree.
//
//   ESTATE_MEMBERSHIP_ISSUER   → <estate>-membership-issuer  (apps/agent-runtime/src/estate-membership-worker.ts)
//   ESTATE_MEMBERSHIP_TRUST    → <estate>-membership-trust   (apps/agent-runtime/src/estate-membership-trust-worker.ts)
//
// The settings are never copied from a sibling estate (env-blocks.mts drops them) and never taken from an override.
const ID = /^[a-z][a-z0-9-]{1,30}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX32 = /^0x(?!0{64}$)[0-9a-f]{64}$/;
function requireThat(ok: unknown, why: string): asserts ok { if (!ok) throw Error(why); }

export const MEMBERSHIP_BINDINGS = ['ESTATE_MEMBERSHIP_ISSUER', 'ESTATE_MEMBERSHIP_TRUST'] as const;
/** The Worker secret the operator sets on the runtime; it is this ceremony's own caller and opens nothing else. */
export const MEMBERSHIP_CALLER_SECRET = 'ESTATE_MEMBERSHIP_ISSUER_TOKEN';
export const membershipServices = (estate: string) => {
  requireThat(ID.test(estate), 'invalid_estate');
  return { ESTATE_MEMBERSHIP_ISSUER: estate + '-membership-issuer', ESTATE_MEMBERSHIP_TRUST: estate + '-membership-trust' } as const;
};

/** Add the two bindings to this estate's block. Idempotent; a binding that names another service stops the build. */
export function stageMembershipBindings(source: string, estate: string) {
  const services = membershipServices(estate);
  const sections = source.split(/(?=^\s*\[{1,2}env\.)/m);
  requireThat(sections.filter((s) => s.trimStart().startsWith('[env.' + estate + ']')).length === 1 &&
    sections.filter((s) => s.trimStart().startsWith('[env.' + estate + '.vars]')).length === 1, 'ambiguous_runtime_config');
  let toml = source;
  for (const binding of MEMBERSHIP_BINDINGS) {
    const want = '[[env.' + estate + '.services]]\nbinding = "' + binding + '"\nservice = "' + services[binding] + '"';
    const bound = sections.filter((s) => s.trimStart().startsWith('[[env.' + estate + '.') &&
      new RegExp('^\\s*binding\\s*=\\s*[\'"]' + binding + '[\'"]', 'm').test(s));
    requireThat(bound.length === 0 || (bound.length === 1 && bound[0]!.trim() === want), 'conflicting_membership_service');
    if (bound.length === 0) toml = toml.trimEnd() + '\n\n' + want + '\n';
  }
  return toml;
}

/** The two private Workers' configurations: no route, no workers.dev or preview host, and only private bindings. */
export function membershipWorkerConfigs(input: { estate: string; runtime: string; vpcServiceId: string; accreditationService: string;
  vars: Record<'CHAIN_ID' | 'BROKER_ISS' | 'ISSUER', string>; trustPins: { accreditation: { uid: string; chainId: number }; rootDigest: string } }) {
  const services = membershipServices(input.estate);
  const { accreditation, rootDigest } = input.trustPins;
  requireThat(UUID.test(input.vpcServiceId) && /^[a-z0-9-]{1,63}$/.test(input.accreditationService) &&
    ![input.runtime, ...Object.values(services)].includes(input.accreditationService) &&
    HEX32.test(rootDigest) && HEX32.test(accreditation?.uid) && Number.isSafeInteger(accreditation.chainId) && accreditation.chainId > 0 &&
    /^[1-9][0-9]*$/.test(input.vars.CHAIN_ID) && input.vars.BROKER_ISS.startsWith('https://') && !!input.vars.ISSUER, 'invalid_membership_installation');
  const closed = { compatibility_date: '2026-06-01', compatibility_flags: ['nodejs_compat'], workers_dev: false, preview_urls: false, routes: [] as string[] };
  return {
    issuer: { name: services.ESTATE_MEMBERSHIP_ISSUER, main: './apps/agent-runtime/src/estate-membership-worker.ts', ...closed,
      vpc_services: [{ binding: 'MEMBERSHIP_VPC', service_id: input.vpcServiceId }] },
    trust: { name: services.ESTATE_MEMBERSHIP_TRUST, main: './apps/agent-runtime/src/estate-membership-trust-worker.ts', ...closed,
      vars: { CHAIN_ID: input.vars.CHAIN_ID, BROKER_ISS: input.vars.BROKER_ISS, ISSUER: input.vars.ISSUER,
        ESTATE_MEMBERSHIP_TRUST_PINS: JSON.stringify({ accreditation: { uid: accreditation.uid, chainId: accreditation.chainId }, rootDigest }) },
      services: [{ binding: 'MEMBERSHIP_ACCREDITATION', service: input.accreditationService }] },
  };
}
