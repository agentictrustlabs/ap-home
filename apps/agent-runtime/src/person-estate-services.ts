// The deployed and reserved holder paths use the same real issuer, live
// facet, independently approved signing service, accreditation and status.
import { timeCall } from '@ap-home/shared/call-times';
import { estateBadgeDeps, type CredentialIssuerEnv } from './credential-issuer-deps.js';
import { createMembershipIssuer, membershipHarness, type MembershipHarness } from './estate-membership-issuer.js';
import { membershipServices, type membershipExpectation, type MembershipEnv } from './estate-membership-home.js';
import { serveIssuerStatus, type issuerDepsOr } from './issuer-publish.js';
import type { requestIssuerKeyReadings } from './issuer-key-reading.js';
import { signApprovedEstateBadge } from './estate-badge-issue.js';

const timedHarness = (h: MembershipHarness): MembershipHarness => ({
  open: (p) => timeCall('issuer/open', () => h.open(p)), record: (i) => timeCall('issuer/record', () => h.record(i)),
  advance: (operation) => timeCall('issuer/advance', () => h.advance(operation)) });
export function estateServicesFor(env: unknown, settings: NonNullable<ReturnType<typeof membershipExpectation>>,
  publish: Exclude<ReturnType<typeof issuerDepsOr>,{status:number}>, liveFacet: ReturnType<typeof requestIssuerKeyReadings>) {
    // Issuance needs all of: the private harness and its own caller token, the issuing key with independent evidence,
    // and the estate's vc+jwt facet. Missing any one, nothing is asked and the page shows what is held.
    const menv = env as unknown as MembershipEnv & CredentialIssuerEnv;
    const jose = publish.issuer.facets.find((f) => f.suite === 'es256-vc-jose');
    const signing = estateBadgeDeps(menv);
    const callerToken = menv.ESTATE_MEMBERSHIP_ISSUER_TOKEN?.trim();
    const issuer = menv.ESTATE_MEMBERSHIP_ISSUER && callerToken && signing && jose && publish.issuer.statusMode === 'vault' &&
        ![menv.AKCS_TOKEN, menv.AKCS_ISSUER_TOKEN, menv.AKCS_HOLDER_TOKEN, menv.AKCS_CREDENTIAL_ISSUE_TOKEN].some((t) => t?.trim() === callerToken)
      ? createMembershipIssuer({
          settings: { estate: settings.estate, estateName: menv.ESTATE_NAME?.trim() || settings.estate, homeOrigin: settings.expected.homeOrigin,
            chainId: settings.expected.chainId, issuer: publish.issuer.agent, keyId: jose.document.facet.keyId, akcsKeyId: jose.akcsKeyId },
          now: Date.now, harness: timedHarness(membershipHarness(menv.ESTATE_MEMBERSHIP_ISSUER, callerToken)),
          wait: (ms) => timeCall('pause', () => new Promise<void>((r) => setTimeout(r, ms))),
          facet: async () => { const f = await timeCall('facet', () => liveFacet(jose.document.facet.keyId)); return f?.live ? f.facet as never : null; },
          sign: (order, credential, facet) => timeCall('sign', () => signApprovedEstateBadge(signing, order, credential, facet)),
        })
      : undefined;
    // An estate that is set up to issue and cannot: say which part is missing, by name only.
    if (!issuer) console.warn(JSON.stringify({ kind: 'estate_issuer_not_bound', harness: !!menv.ESTATE_MEMBERSHIP_ISSUER, callerToken: !!callerToken,
      signing: !!signing, joseFacet: !!jose, statusMode: publish.issuer.statusMode }));
    return membershipServices(env as unknown as MembershipEnv, {
      now: Date.now, issuer,
      resolveFacet: async (keyId) => {
        const live = await liveFacet(keyId);
        return live?.live ? { ok: true, facet: live.facet } : { ok: false, reason: live ? 'issuer_key_not_valid' : 'issuer_key_unresolved' };
      },
      statusList: async (path) => {
        const served = await serveIssuerStatus(publish, '/status/' + path);
        if (served.status !== 200) throw Error('status_list_unavailable');
        return served.body;
      },
    });
}
