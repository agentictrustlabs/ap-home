// One private endpoint. Distinct, revocable caller credentials for the issuer
// and holder. Give the prover only the holder credential, never this full object.
import type { EstateCredentialTypeId } from '@ap-home/shared/estate-credential-types';

export interface EvidenceEnv {
  CREDENTIAL_EVIDENCE?: string;
  /** The estate's own evidence authority (evidence/estate-authority-worker.ts), a private service binding. Bound, an
   *  order for one of the estate's credential types goes to it, under the same issuer caller token, and never to
   *  `CREDENTIAL_EVIDENCE.url`. Unbound, nothing changes: every order goes to the URL as before. */
  ESTATE_CREDENTIAL_EVIDENCE?: { fetch(request: Request): Promise<Response> };
  AKCS_TENANT_ID?: string;
  CHAIN_ID?: string;
}

export type OpenAcOrder = {
  kind: 'membership' | 'reader';
  subject: string;
  keyId: string;
  akcsKeyId: string;
  credentialType: string;
  operation: string;
  issuer: string;
  claims: Array<{ key: string; value: string }>;
  holderKey: { kty: 'EC'; crv: 'P-256'; x: string; y: string };
  size: '1k' | '2k' | '4k' | '8k';
  expiresAt?: number;
};
export type WalletOrder = {
  kind: 'wallet';
  subject: string;
  keyId: string;
  credentialType: string;
  operation: string;
  holderKey: { kty: string; crv: string; x: string; y: string };
  pseudonym: string;
  draft: { type: string; statement: string; claims: Record<string, string>; validFrom: string };
  expiresAt: number;
};
// Only opaque operation and account references cross the workload boundary.
// The estate approver obtains the connection, its evidence, the slot and the
// document independently. `credentialType` names a row of the estate's table
// (estate-credential-types.ts). One order shape and one path for every row.
export type EstateBadgeOrder = {
  kind: 'estate-membership';
  subject: string;
  member: string;
  keyId: string;
  akcsKeyId: string;
  credentialType: EstateCredentialTypeId;
  /** Absent for the original estate policies. Included in the approved order digest. */
  profile?: 'reserved';
  operation: `0x${string}`;
};
export type IssueOrder = OpenAcOrder | WalletOrder | EstateBadgeOrder;
/** `signature` only for an estate credential whose authority asks the estate station (base64url, 64 bytes): the
 *  issuing signature over `input`, with no evidence token. Otherwise `evidenceToken` is the evidence for the caller's
 *  own signature request. Exactly one of the two is present. */
export type PreparedIssue = { input: string; evidenceToken: string; disclosures: string[]; signature?: string };
export type PrepareIssuance = (request: IssueOrder) => Promise<PreparedIssue>;

/** The estate authority Worker's internal origin (evidence/estate-authority-worker.ts `AUTHORITY_ORIGIN`). */
export const ESTATE_AUTHORITY_ORIGIN = 'https://credential-evidence.internal';

export function evidenceCaller(env: EvidenceEnv, role: 'issuer' | 'holder') {
  try {
    if (Object.keys(env).some(name => /^(?:ISSUANCE|PRESENTATION)_EVIDENCE_ES256_KEY$/.test(name))) return null;
    const config = JSON.parse(env.CREDENTIAL_EVIDENCE ?? '');
    if (Object.keys(config).some(name => !['url', 'issuer', 'holder'].includes(name))) return null;
    const { url, issuer, holder } = config;
    const token = config[role];
    const chainId = Number(env.CHAIN_ID);
    const tenantId = env.AKCS_TENANT_ID;
    if (typeof url !== 'string' || new URL(url).origin !== url || !url.startsWith('https://') ||
        !Number.isSafeInteger(chainId) || chainId < 1 || !tenantId || typeof token !== 'string' ||
        !/^[a-zA-Z0-9_-]{43,256}$/.test(token) || issuer === holder) return null;
    return { url, token, chainId, tenantId };
  } catch { return null; }
}

export function externalIssuance(env: EvidenceEnv): PrepareIssuance | null {
  const caller = evidenceCaller(env, 'issuer');
  if (!caller) return null;
  const estate = env.ESTATE_CREDENTIAL_EVIDENCE;
  return async request => {
    const { url, token, chainId, tenantId } = caller;
    try {
      const reserved = request.kind === 'estate-membership' && request.profile === 'reserved';
      if (reserved && !estate) throw Error('reserved_authority_required');
      const init = {
        method: 'POST', redirect: 'manual' as const, credentials: 'omit' as const, signal: AbortSignal.timeout(25_000),
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ chainId, tenantId, request }),
      };
      // One authority per order kind, chosen by the installation's bindings. A bound authority that refuses or
      // fails is the answer: an estate order is never then sent to the URL.
      const response = request.kind === 'estate-membership' && estate
        ? await estate.fetch(new Request(ESTATE_AUTHORITY_ORIGIN + '/v1/credential-evidence', init))
        : await fetch(url + '/v1/credential-evidence', init);
      if (response.status !== 200 || response.redirected) throw Error();
      const { input, evidenceToken, disclosures, signature } = await response.json() as Partial<PreparedIssue>;
      // The estate authority's answer is the issuing signature itself. Only that authority may answer so.
      if (signature !== undefined) {
        if (request.kind !== 'estate-membership' || !estate || evidenceToken !== undefined || typeof input !== 'string' ||
            !/^[\w-]+\.[\w-]+$/.test(input) || typeof signature !== 'string' || !/^[\w-]{86}$/.test(signature) ||
            !Array.isArray(disclosures) || disclosures.length) throw Error();
        return { input, evidenceToken: '', disclosures: [], signature };
      }
      if (reserved || typeof input !== 'string' || !/^[\w-]+\.[\w-]+$/.test(input) ||
          typeof evidenceToken !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]{86}$/.test(evidenceToken) ||
          !Array.isArray(disclosures) || (request.kind === 'estate-membership' ? disclosures.length !== 0 : !disclosures.length) ||
          !disclosures.every(v => typeof v === 'string' && /^[\w-]+$/.test(v)))
        throw Error();
      return { input, evidenceToken, disclosures };
    } catch { throw Error('credential_evidence_unavailable'); }
  };
}
