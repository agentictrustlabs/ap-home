// THE ORGANIZATION ISSUES A MEMBER'S CREDENTIAL — spec 444 W3, capability `credential.issue`.
//
// The ORGANIZATION's act, run at its own agent under a mandate its steward signs (the steward's credential signs as the
// organization). Five steps, each refusing in words and none falling back (ADR-0013):
//   1. STANDING   the member holds a membership in the organization's own records (`org.membership:member:<address>`);
//                 issuing never makes anybody a member — admitting is `organization.membership.invite`.
//   2. ISSUER     the organization's `credential.issuer-facet:<keyId>` record names its facet, the key service's issuing
//                 key (`issuer-key:` purpose, P-256), the credential type and the claim layout.
//   3. ISSUE      `issueOpenAcCredential` in that layout, bound to the member's DEVICE key, signed by the issuing key
//                 under externally authorized issuance evidence over { digest, issuer_key_id, credential_type }.
//   4. RECORD     `credential.issued:<digest>` in the ORGANIZATION's vault (appc:Issuance): digest, facet, type, member,
//                 the device key's thumbprint — never the claim values.
//   5. DELIVER    the credential returns in the act's result for the member's agent to keep in HER vault.
// The claim values: `member` is the organization's own fact (the roster says so); any other claim in the layout is one
// the steward vouches for in the args and signs for with the mandate — never invented here.
import { InputRequired, type ToolSpec, type ToolInvoker } from '@agenticprimitives/orchestration';
import type { OpenAcOrder, PrepareIssuance } from './evidence/client.js';
import { OpenAcIssueRefusal } from '@agenticprimitives/privacy-credentials-openac/issuer';
import { ADAPTER, CARRIES } from './adapter-declarations.js';
import { membershipAccountProfiles } from './organization-member-profile.js';
import { REQUEST_PREFIX, type CredentialRequestV1 } from './credential-request.js';
import { subjectOfRead } from '@agenticprimitives/context';

export const CREDENTIAL_ISSUE_CAPABILITY = 'credential.issue' as const;
/** The organization's issuer facet record (spec 444 W3), keyed by the facet's key id. */
export const ISSUER_FACET_PREFIX = 'credential.issuer-facet:' as const;
/** What the organization keeps of an issuance (`appc:Issuance`): the digest, never the claim values. */
export const ISSUED_PREFIX = 'credential.issued:' as const;
/** The organization's vouch for a credential on its live-credential row (ap-federation's projection submission record). */
export const SUBMISSION_PREFIX = 'federation.projection-submission:' as const;
/** The credential as its holder keeps it (`appc:AnonymousCredential`), in her own vault. */
export const HOLDER_CREDENTIAL_PREFIX = 'credential.anonymous:' as const;
const ADDR = /^0x[0-9a-f]{40}$/;

/** The organization's issuer record (`credential.issuer-facet:<keyId>`), as the issuer ceremony writes it. */
export interface IssuerFacetRecordV1 {
  type: 'ap.issuer-facet.v1';
  keyId: string;                              // the facet key id, `issuer-key:sd-jwt:<org>-<n>`
  akcsKeyId: string;                          // the key service's issuing key (purpose `issuer-key:…`, P-256)
  credentialType: string;                     // e.g. `membership`
  claimSchema: string[];                      // the layout the door accepts, slot = claim
  vcSize?: '1k' | '2k' | '4k' | '8k';
  issuer: string;                             // `iss` — the organization's CAIP-10 account
  attestation?: string;
}

export const CREDENTIAL_ISSUE_TOOL: ToolSpec = {
  id: CREDENTIAL_ISSUE_CAPABILITY,
  adapter: ADAPTER.sync,
  carries: CARRIES.credential,
  verbs: ['issue', 'vouch', 'certify'],
  establishes: 'authoritative',
  description:
    'For an account membership provide org, member and credentialType OrganizationMember. The agent finds the private request. The account profile defaults to ap-account-v1. Specify ap-sa-v1 only for an approved Smart Agent request. Omit deviceKey and claims. '
    + 'For the ordinary device-bound request this action issues a MEMBER of the organization an anonymous credential the organization vouches for (membership; over-18 when '
    + 'the steward vouches for it), bound to the member\'s device key, so the member can later prove it at a door without '
    + 'saying who she is. Requires a mandate from the organization. Only to a member the organization\'s own records name — '
    + 'it never makes anybody a member (that is an invitation). Args: org (the organization, as the ask names it — whose '
    + 'authority this needs), member (the member\'s agent, as the ask names them), deviceKey (the member\'s P-256 device '
    + 'key JWK — omit it when she asked through her own agent, whose request names it), claims (claim name → 7-digit value for any claim besides membership the steward '
    + 'vouches for, e.g. { age: "0000021" }).',
  inputSchema: {
    type: 'object',
    properties: {
      org: { type: 'string', description: 'The issuing organization (a name or an address)' },
      member: { type: 'string', description: 'The member it is issued to (a name or an address)' },
      credentialType: { type: 'string', enum: ['OrganizationMember'], description: 'Issue an approved organization membership. Omit for a device-bound anonymous credential.' },
      accountProfile: { type: 'string', enum: [...membershipAccountProfiles], description: 'Only for OrganizationMember. Defaults to ap-account-v1.' },
      requestDigest: { type: 'string', description: 'Private reference for the approved OrganizationMember account request.' },
      deviceKey: { type: 'object', description: 'The member\'s device key, a P-256 JWK { kty, crv, x, y }' },
      claims: { type: 'object', description: 'Claim name → 7-digit value the steward vouches for (besides membership)' },
    },
    // deviceKey is NOT required: a member's open request (`credential.request`) names it, and the act asks when neither does.
    required: ['org', 'member'],
  },
  capability: { id: CREDENTIAL_ISSUE_CAPABILITY, action: 'issue', resourceArg: 'org', authorityArg: 'org' },
  risk: 'high',
  subject: 'org',
  interaction: { navigationTarget: 'members' },
};

export interface CredentialIssueDeps {
  readRecord: (subject: string, recordType: string) => Promise<unknown>;
  /** The organization's record keys (`internal.coordination.vaultSurvey`) — how its issuer facet is found. */
  survey?: (subject: string) => Promise<Array<{ recordType: string }>>;
  writeRecord: (subject: string, recordType: string, record: unknown) => Promise<{ ok: boolean; error?: string }>;
  /** The issuing key's signer (the key service, `ES256_ISSUE_SHA256`), given the evidence for THIS signature. */
  issuingSign: (akcsKeyId: string, message: Uint8Array, evidence: { evidenceToken: string; audience: string }) => Promise<Uint8Array>;
  /** The issuing key's public JWK, as the key service publishes it — what a holder's prover verifies the signature with. */
  issuerPublicJwk: (akcsKeyId: string) => Promise<Record<string, unknown>>;
  /** Obtain only an approved signing input, its disclosures and bound evidence. */
  prepareIssuance: PrepareIssuance;
  credentialDigestOf: (jwt: string) => Promise<string>;
  thumbprintOf: (jwk: { x: string; y: string }) => string;
  nameOf?: (address: string) => Promise<string | null>;
}

export async function signApprovedOpenAc(deps: Pick<CredentialIssueDeps, 'prepareIssuance' | 'issuingSign'>, order: OpenAcOrder) {
  const { input, disclosures, evidenceToken } = await deps.prepareIssuance(order);
  const signature = await deps.issuingSign(order.akcsKeyId, new TextEncoder().encode(input), { evidenceToken, audience: order.keyId });
  if (signature.length !== 64) throw Error('invalid_issuer_signature');
  const encoded = btoa(String.fromCharCode(...signature)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  return { jwt: input + '.' + encoded, disclosures };
}

const isP256 = (k: unknown): k is { kty: 'EC'; crv: 'P-256'; x: string; y: string } => {
  const o = k as Record<string, unknown> | null;
  return !!o && o.kty === 'EC' && o.crv === 'P-256' && typeof o.x === 'string' && typeof o.y === 'string';
};

export function credentialIssueInvoker(deps: CredentialIssueDeps, mandateDelegator: string, steward: string | undefined): ToolInvoker {
  return async (toolId, args, ctx) => {
    // The device-bound path accepts only its declared arguments. An unknown or incomplete account
    // request must never spend an OpenAC mandate, even if called outside the usual harness dispatch.
    if (Object.keys(args).some(k => !['org', 'member', 'deviceKey', 'claims'].includes(k))) {
      return { code: 'credential_issue_arguments', refused: 'Use the approved arguments for one credential profile.' };
    }
    const stepRef = ctx.step.id ?? `s${ctx.index}`;
    const org = String(args.org ?? '').toLowerCase();
    const member = String(args.member ?? '').toLowerCase();
    if (org !== mandateDelegator.toLowerCase()) throw new Error(`a credential is issued by the mandate's delegator (${mandateDelegator}); the plan named ${org || 'no organization'}`);
    if (!steward) return { refused: 'issuing a credential is a steward\'s act, and there is no signed-in person on this run' };
    // Issuance reads only the mandate's own organization. Apply the standard subject gate as well
    // as the authority binding above, so malformed subjects cannot reach the vault port.
    const subject = subjectOfRead(args, mandateDelegator as `0x${string}`, steward as `0x${string}`, { arg: 'org', noun: 'organization', toolId, stepRef, selfKind: 'org' });
    if ('refused' in subject) return subject;
    if (!ADDR.test(member)) throw new InputRequired({ kind: 'data', stepRef, toolId, prompt: 'Issue to whom? Give the member\'s agent address.', fields: [{ name: 'member', label: 'Member', type: 'address', required: true }] } as never);
    // HER REQUEST, when she made one (`credential.request`): the device key she asked for it to be bound to. A key in the
    // args wins — the steward may be issuing from a request made some other way — and one of the two is required.
    const request = (await deps.readRecord(org, `${REQUEST_PREFIX}${member}`).catch(() => null)) as CredentialRequestV1 | null;
    if (!isP256(args.deviceKey) && request?.type === 'ap.credential-request.v1' && request.status === 'open' && isP256(request.deviceKey)) args = { ...args, deviceKey: request.deviceKey };
    if (!isP256(args.deviceKey)) throw new InputRequired({ kind: 'data', stepRef, toolId, prompt: 'The member\'s device key (a P-256 JWK) — her agent supplies it.', fields: [{ name: 'deviceKey', label: 'Device key', type: 'json', required: true }] } as never);

    // 1. STANDING — the roster is the organization's own record.
    const membership = await deps.readRecord(org, `org.membership:member:${member}`);
    const who = (deps.nameOf ? await deps.nameOf(member).catch(() => null) : null) ?? member;
    if (!membership) return { refused: `${who} is not a member in this organization's records — issuing never admits anyone (that is an invitation)`, code: 'not_a_member' };

    // 2. ISSUER — the organization's facet record.
    const facetTypes = deps.survey ? (await deps.survey(org)).map((r) => r.recordType).filter((t) => t.startsWith(ISSUER_FACET_PREFIX)).sort() : [];
    const facet = facetTypes.length ? (await deps.readRecord(org, facetTypes[0]!)) as IssuerFacetRecordV1 | null : null;
    if (!facet || facet.type !== 'ap.issuer-facet.v1' || !facet.akcsKeyId || !Array.isArray(facet.claimSchema)) return { refused: 'this organization has no issuer facet — its steward publishes one before it can issue', code: 'no_issuer_facet' };

    // 3. ISSUE — the layout's claims: `member` from the roster, the rest from the steward's vouching args.
    const vouched = (args.claims ?? {}) as Record<string, unknown>;
    const claims: Array<{ key: string; value: string }> = [];
    for (const key of facet.claimSchema) {
      if (key === 'member') { claims.push({ key, value: '0000001' }); continue; }
      const v = vouched[key];
      if (typeof v !== 'string' || !/^\d{7}$/.test(v)) throw new InputRequired({ kind: 'data', stepRef, toolId, prompt: `The organization vouches for "${key}" in this credential — what value (7 digits)?`, fields: [{ name: `claims.${key}`, label: key, type: 'text', required: true }] } as never);
      claims.push({ key, value: v });
    }
    let issued;
    try {
      issued = await signApprovedOpenAc(deps, {
        kind: 'membership', subject: org, keyId: facet.keyId, credentialType: facet.credentialType,
        akcsKeyId: facet.akcsKeyId, operation: member, issuer: facet.issuer, claims, size: facet.vcSize ?? '1k',
        holderKey: { kty: 'EC', crv: 'P-256', x: (args.deviceKey as { x: string }).x, y: (args.deviceKey as { y: string }).y },
      });
    } catch (e) {
      if (e instanceof OpenAcIssueRefusal) return { refused: `the credential was not issued — ${e.message}`, code: e.code };
      throw e;
    }
    const digest = await deps.credentialDigestOf(issued.jwt);

    // 4. RECORD — what was issued, in the ORGANIZATION's vault; never the claim values.
    const w = await deps.writeRecord(org, `${ISSUED_PREFIX}${digest}`, {
      type: 'ap.issuance.v1', digest, issuerKeyId: facet.keyId, credentialType: facet.credentialType, issuedTo: member,
      deviceKeyThumbprint: deps.thumbprintOf(args.deviceKey as { x: string; y: string }), claimSchema: facet.claimSchema, issuedAt: new Date().toISOString(), by: steward.toLowerCase(),
    });
    if (!w.ok) return { refused: `the credential was signed but the organization could not record it (${w.error ?? 'vault refused'}) — it is not delivered`, code: 'record_failed' };

    // 4b. VOUCH — the organization's submission to its live-credential row (spec 444 W3 §4), in ITS vault, the record the
    //     federation projector reads and anchors from (ap-federation `vault-ledger.ts`, `apest:ProjectionSubmission`). The
    //     blind is random and held here and by the holder's status presentation only; the leaf names no subject.
    const blind = `0x${[...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
    const vouch = await deps.writeRecord(org, `${SUBMISSION_PREFIX}live-credential:${digest.toLowerCase()}`, {
      type: 'ap.federation-submission.v1', estate: org, set: 'live-credential', digest: digest.toLowerCase(), blind,
      subject: `0x${'00'.repeat(20)}`, submittedBy: steward.toLowerCase(), source: CREDENTIAL_ISSUE_CAPABILITY, submittedAt: new Date().toISOString(),
    });
    if (!vouch.ok) return { refused: `the credential was issued and recorded, but the organization could not vouch for it on its live-credential row (${vouch.error ?? 'vault refused'}) — it is not delivered, because a door would refuse its status`, code: 'vouch_failed' };

    // 5. DELIVER — into the MEMBER's vault, written by HER OWN grant in her own object (the payee's-receipt pattern, spec 360
    //    E5): the organization holds no authority over her vault and needs none to hand her what is hers. Delivered, the
    //    act's result carries the digest and not the credential, so the steward's transcript never holds her claims.
    const credential = {
      type: 'ap.anonymous-credential.v1', issuerKeyId: facet.keyId, jwt: issued.jwt, disclosures: issued.disclosures,
      issuerPublicKeyJwk: await deps.issuerPublicJwk(facet.akcsKeyId), digest, claimSchema: facet.claimSchema,
      deviceKeyThumbprint: deps.thumbprintOf(args.deviceKey as { x: string; y: string }), issuedAt: new Date().toISOString(),
    };
    const kept = await deps.writeRecord(member, `${HOLDER_CREDENTIAL_PREFIX}${digest.toLowerCase()}`, credential);
    if (!kept.ok) {
      // NOT a fallback: the credential is issued and vouched for, and it must reach her by some hand, so the steward gets it
      // to pass on — said in words, with the reason her vault refused.
      return {
        issued: true, delivered: false, org, member, digest, issuerKeyId: facet.keyId, credentialType: facet.credentialType, credential,
        answer: `${who}'s credential was issued and vouched for, but her vault did not take it (${kept.error ?? 'refused'}) — she enables storage at her Home; until then it is here for you to pass on.`,
      };
    }
    // Her request, if she made one, is answered: marked issued with the digest (never the claims).
    if (request?.type === 'ap.credential-request.v1' && request.status === 'open') {
      await deps.writeRecord(org, `${REQUEST_PREFIX}${member}`, { ...request, status: 'issued', issued: { digest, at: new Date().toISOString(), by: steward.toLowerCase() } }).catch(() => undefined);
    }
    return {
      issued: true, delivered: true, org, member, digest, issuerKeyId: facet.keyId, credentialType: facet.credentialType,
      answer: `${who} has a ${facet.credentialType} credential from this organization, issued under ${facet.keyId}, now in her own vault. The organization keeps the record and the vouch; the claims are hers.`,
    };
  };
}
