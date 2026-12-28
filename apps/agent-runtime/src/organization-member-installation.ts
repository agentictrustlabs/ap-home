// Spec 470. Each private source has its own role, grants and pins. This is an installation
// check, not a readiness proof. Runtime still verifies every signed decision.
import { z } from 'zod';
import { createAccountSignatureReader } from '@agenticprimitives/chain-state-viem';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import { finalitySource, jsonRpc, pinnedChainPort } from '@ap-home/shared/verified-chain';
import { verifierClient } from './account-email/home.js';
import { createMembershipSources, type MembershipDecisionRecords, type MembershipSourcePorts } from './organization-member-decisions.js';
import { membershipDigest } from './organization-member-profile.js';
import { pilot } from './organization-member-providers.js';

const digest = membershipDigest.transform(x => x as `0x${string}`);
const address = z.string().regex(/^0x(?!0{40}$)[0-9a-f]{40}$/).transform(x => x as `0x${string}`);
const settings = z.strictObject({
  type: z.literal('ap.organization-member-source.v1'),
  role: z.enum(['church', 'holder', 'signer', 'decisions']),
  pilotDigest: digest, chainId: z.int().positive(), genesisHash: digest, townEpoch: z.string().min(1).max(128),
  approvedAccounts: z.strictObject({
    codeHashes: z.array(digest).min(1).max(8), implementations: z.array(address).min(1).max(8),
  }),
});
export { settings as membershipSourceSettings };
type Role = z.infer<typeof settings>['role'];
export interface MembershipSourceEnv {
  ORGANIZATION_MEMBER_PILOT: string;
  ORGANIZATION_MEMBER_BOUND_HOLDER?: MembershipSourcePorts['boundHolder'];
  ORGANIZATION_MEMBER_SOURCE: string;
  RPC_URL: string;
  TOWN_FINALITY: ReturnType<typeof finalitySource>;
  PRIVATE_RECORDS: MembershipDecisionRecords;
  CHURCH_VAULT?: Pick<MembershipSourcePorts, 'readRecord'>;
  MANDATE_VERIFIER?: Pick<MembershipSourcePorts, 'readMandate' | 'bindMandate'>;
}

const required = {
  church: ['situation', 'approval', 'control'],
  holder: ['situation', 'consent'],
  signer: ['situation', 'approval'],
  decisions: ['situation', 'draft', 'commit', 'control'],
} as const;

export function membershipSource<R extends Role>(role: R, env: MembershipSourceEnv, now = () => Math.floor(Date.now() / 1000)): ReturnType<typeof createMembershipSources>[R] {
  const fail = () => { throw Error('membership_source_unconfigured'); };
  const parse = () => {
    try {
      const p = pilot.parse(JSON.parse(env.ORGANIZATION_MEMBER_PILOT));
      const config = settings.parse(JSON.parse(env.ORGANIZATION_MEMBER_SOURCE));
      const t = now();
      const bound = env.ORGANIZATION_MEMBER_BOUND_HOLDER;
      if ((p.boundHolder && (!bound || typeof bound.readBoundHolderSignature !== 'function' ||
          (role === 'decisions' && typeof bound.enrollment !== 'function'))) ||
          config.role !== role || config.pilotDigest !== accountDigest(p) || config.chainId !== p.chainId ||
          !Number.isSafeInteger(t) || t < p.validFrom || t >= p.validUntil ||
          new Set(p.participants).size !== p.participants.length ||
          required[role].some(k => typeof env.PRIVATE_RECORDS?.[k] !== 'function') ||
          (role === 'church' ? typeof env.CHURCH_VAULT?.readRecord !== 'function' : env.CHURCH_VAULT !== undefined) ||
          (role === 'decisions' && typeof env.MANDATE_VERIFIER?.bindMandate !== 'function') ||
          (role === 'holder' ? env.MANDATE_VERIFIER !== undefined : typeof env.MANDATE_VERIFIER?.readMandate !== 'function')) return fail();
      const bindings = [bound, env.PRIVATE_RECORDS, env.MANDATE_VERIFIER, env.CHURCH_VAULT, env.TOWN_FINALITY].filter(Boolean);
      if (new Set(bindings).size !== bindings.length) return fail();
      const rpc = jsonRpc(env.RPC_URL);
      const finality = finalitySource({ binding: env.TOWN_FINALITY });
      const { chainId, genesisHash, approvedAccounts, townEpoch: epoch } = config;
      const port = pinnedChainPort({ chainId, epoch, rpc, finality });
      // One invocation per reader. Canonical reads pin the block hash at the finality service's verified head.
      return createAccountSignatureReader({ chainId, genesisHash, approvedAccounts, head: 'finalized',
        client: verifierClient(port, rpc) as never });
    } catch { return fail(); }
  };
  const accounts = parse();
  return createMembershipSources({
    pilot: env.ORGANIZATION_MEMBER_PILOT, now, accounts, records: env.PRIVATE_RECORDS, boundHolder: env.ORGANIZATION_MEMBER_BOUND_HOLDER,
    readRecord: (org, key) => env.CHURCH_VAULT ? env.CHURCH_VAULT.readRecord(org, key) : fail(),
    bindMandate: q => role === 'decisions' && env.MANDATE_VERIFIER?.bindMandate ? env.MANDATE_VERIFIER.bindMandate(q) : fail(),
    readMandate: scope => env.MANDATE_VERIFIER ? env.MANDATE_VERIFIER.readMandate(scope) : fail(),
  })[role];
}
