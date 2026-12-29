// THE ESTATE'S MEMBERSHIP TRUST READER (the runtime's `ESTATE_MEMBERSHIP_TRUST` binding; spec 462 §3, spec 461 §4.3).
// It answers one question, for one pinned issuer and each type the estate issues (the rows of
// estate-credential-types.ts): does the estate accredit its Connect issuer to attest this type under this definition,
// under the pinned root, now?
//
// Private service only. The walk itself (anchors, signatures, accreditor status, attenuation, root) is the bound
// `resolve` port: Core's `resolveAccreditation` over the installation's own finalized readers. This reader adds the
// pins around it: a question about any other issuer, type or definition is refused, the walk is judged at this
// reader's clock (never the caller's), and anything but `accredited` under the pinned root is "no".
// Evidence, never authority: the answer lets a credential be shown as valid. It moves no money and opens no record.
import { estateCredentialRowsAt } from './estate-credential-types.js';
import { privateCredentialJson } from './private-credential-service.js';

type Hex32 = `0x${string}`;
const hash = (v: unknown): v is Hex32 => typeof v === 'string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(v);
const address = (v: unknown): v is `0x${string}` => typeof v === 'string' && /^0x(?!0{40}$)[0-9a-f]{40}$/.test(v);

export interface MembershipTrustPins {
  homeOrigin: string;
  chainId: number;
  /** The Connect service agent, lowercase. */
  issuer: `0x${string}`;
  /** The issuer's own accreditation link, as anchored. */
  accreditation: { uid: Hex32; chainId: number };
  /** The digest of the one root authorization this estate trusts for the type. */
  rootDigest: Hex32;
}
export interface AccreditationQuestion {
  issuer: string;                        // CAIP-10
  accreditation: { uid: Hex32; chainId: number };
  credentialType: string;
  typeDefinition: Hex32;
  at: number;                            // seconds
  rootDigest: Hex32;
}
export interface MembershipTrustOptions {
  pins: MembershipTrustPins;
  now(): number; // ms
  /** The accreditation walk. Null, a throw, `indeterminate` and `not_accredited` are all "not accredited". */
  resolve(question: AccreditationQuestion): Promise<{ decision: string; root?: { digest?: string } } | null>;
}

const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

export function createMembershipTrust(options: MembershipTrustOptions) {
  const pins = structuredClone(options.pins);
  if (!pins.homeOrigin.startsWith('https://') || new URL(pins.homeOrigin).origin !== pins.homeOrigin ||
      !Number.isSafeInteger(pins.chainId) || pins.chainId < 1 || !address(pins.issuer) || !hash(pins.rootDigest) ||
      !hash(pins.accreditation?.uid) || !Number.isSafeInteger(pins.accreditation.chainId) || pins.accreditation.chainId < 1)
    throw Error('invalid_membership_trust');
  // One pinned definition per row of the estate's table. A question about any other type has no entry and is "no".
  const definitions = new Map(estateCredentialRowsAt(pins.homeOrigin).map((row) => [row.typeId, row.profile(pins.homeOrigin).pins.definitionDigest]));

  /** The verifier's `accredited` question (estate-membership.ts). False unless every pin and the live walk agree. */
  async function accredited(q: { issuer?: unknown; typeId?: unknown; definitionDigest?: unknown; now?: unknown }): Promise<boolean> {
    const at = Math.floor(options.now() / 1000);
    const typeId = typeof q.typeId === 'string' ? q.typeId : '';
    const definitionDigest = definitions.get(typeId);
    if (q.issuer !== pins.issuer || !definitionDigest || q.definitionDigest !== definitionDigest ||
        typeof q.now !== 'number' || !Number.isSafeInteger(q.now) || Math.abs(q.now - at) > 120) return false;
    try {
      const result = await options.resolve({ issuer: 'eip155:' + pins.chainId + ':' + pins.issuer, accreditation: { ...pins.accreditation },
        credentialType: typeId, typeDefinition: definitionDigest as Hex32, at, rootDigest: pins.rootDigest });
      return result?.decision === 'accredited' && result.root?.digest === pins.rootDigest;
    } catch {
      return false;
    }
  }

  return {
    accredited,
    /** `POST https://estate-membership-trust.internal/accredited`, from the runtime's private binding only. */
    async fetch(request: Request): Promise<Response> {
      try {
        if (request.method !== 'POST' || request.url !== 'https://estate-membership-trust.internal/accredited' ||
            ['authorization', 'cookie', 'origin', 'sec-fetch-site'].some((h) => request.headers.has(h))) throw Error();
        const q = await privateCredentialJson(request, 1024) as Record<string, unknown>;
        if (!q || typeof q !== 'object' || Array.isArray(q) || Object.keys(q).sort().join() !== 'definitionDigest,issuer,now,typeId') throw Error();
        // The echo is the pinned pair, sent only with a yes: the caller compares it with what it asked.
        return await accredited(q)
          ? Response.json({ accredited: true, issuer: pins.issuer, definitionDigest: q.definitionDigest }, { headers })
          : Response.json({ accredited: false }, { headers });
      } catch {
        return Response.json({ accredited: false }, { status: 403, headers });
      }
    },
  };
}
