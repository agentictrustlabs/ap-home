// Private deployment only: no route, no workers.dev host, reached through the runtime's `ESTATE_MEMBERSHIP_TRUST`
// service binding. The pins are this estate's own settings; the walk is a bound private service. No caller chooses
// the issuer, the type, the root or the time.
import { parseEstateIssuer } from '@ap-home/shared/estate-issuer';
import { createMembershipTrust, type MembershipTrustOptions } from './estate-membership-trust.js';

export interface MembershipTrustEnv {
  CHAIN_ID: string;
  BROKER_ISS: string;
  ISSUER: string;
  /** `{ "accreditation": { "uid", "chainId" }, "rootDigest" }`: public values, pinned from the approved accreditation. */
  ESTATE_MEMBERSHIP_TRUST_PINS: string;
  /** Core's `resolveAccreditation` over this installation's finalized readers, trusting exactly `rootDigest`. */
  MEMBERSHIP_ACCREDITATION: { resolve: MembershipTrustOptions['resolve'] };
}

export function createMembershipTrustWorker(env: MembershipTrustEnv, now: () => number = Date.now) {
  const issuer = parseEstateIssuer(env.ISSUER);
  const pinned = JSON.parse(env.ESTATE_MEMBERSHIP_TRUST_PINS) as { accreditation: { uid: `0x${string}`; chainId: number }; rootDigest: `0x${string}` };
  if (!issuer || issuer.chainId !== Number(env.CHAIN_ID) || typeof env.MEMBERSHIP_ACCREDITATION?.resolve !== 'function' ||
      !pinned || Object.keys(pinned).sort().join() !== 'accreditation,rootDigest' ||
      Object.keys(pinned.accreditation ?? {}).sort().join() !== 'chainId,uid') throw Error('invalid_membership_trust');
  return createMembershipTrust({
    pins: { homeOrigin: env.BROKER_ISS.trim(), chainId: issuer.chainId, issuer: issuer.agent.toLowerCase() as `0x${string}`,
      accreditation: pinned.accreditation, rootDigest: pinned.rootDigest },
    now,
    // Invoked on the bound service so Cloudflare RPC keeps its receiver.
    resolve: (question) => env.MEMBERSHIP_ACCREDITATION.resolve(question),
  });
}

export default {
  async fetch(request: Request, env: MembershipTrustEnv) {
    try { return await createMembershipTrustWorker(env).fetch(request); }
    catch { return Response.json({ accredited: false }, { status: 503, headers: { 'cache-control': 'no-store' } }); }
  },
};
