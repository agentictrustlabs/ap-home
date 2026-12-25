// One private endpoint. Distinct, revocable caller credentials for the issuer
// and holder. Give the prover only the holder credential, never this full object.
import type { EstateCredentialTypeId } from '@ap-home/shared/estate-credential-types';

export interface EvidenceEnv {
  CREDENTIAL_EVIDENCE?: string;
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
  operation: `0x${string}`;
};
export type IssueOrder = OpenAcOrder | WalletOrder | EstateBadgeOrder;
export type PreparedIssue = { input: string; evidenceToken: string; disclosures: string[] };
export type PrepareIssuance = (request: IssueOrder) => Promise<PreparedIssue>;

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
  return async request => {
    const { url, token, chainId, tenantId } = caller;
    try {
      const response = await fetch(url + '/v1/credential-evidence', {
        method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(25_000),
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ chainId, tenantId, request }),
      });
      if (response.status !== 200 || response.redirected) throw Error();
      const { input, evidenceToken, disclosures } = await response.json() as PreparedIssue;
      if (typeof input !== 'string' || !/^[\w-]+\.[\w-]+$/.test(input) ||
          typeof evidenceToken !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]{86}$/.test(evidenceToken) ||
          !Array.isArray(disclosures) || (request.kind === 'estate-membership' ? disclosures.length !== 0 : !disclosures.length) ||
          !disclosures.every(v => typeof v === 'string' && /^[\w-]+$/.test(v)))
        throw Error();
      return { input, evidenceToken, disclosures };
    } catch { throw Error('credential_evidence_unavailable'); }
  };
}
