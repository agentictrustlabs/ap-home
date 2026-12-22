import { buildEvent, type RequiredAuditSink } from '@agenticprimitives/audit';
import type { Es256EvidenceMinter } from '@agenticprimitives/delegation';

/** The evidence is itself a short-lived signing authorization. Withhold it until its own row lands. */
export async function mintAuditedIssuanceEvidence(
  store: RequiredAuditSink | null,
  minter: () => Pick<Es256EvidenceMinter, 'mint'>,
  issuer: string,
  claims: { digest: string; issuer_key_id: string; credential_type: string },
): Promise<string> {
  if (!store || !/^0x[0-9a-f]{64}$/i.test(claims.digest)) throw new Error('required issuer audit unavailable');
  const evidence = await minter().mint(issuer, claims);
  try {
    const stored = await store.write(buildEvent({
      action: 'credential.issuance-evidence.mint', outcome: 'success',
      actor: { type: 'system', id: 'credential-issuer' }, digest: claims.digest as `0x${string}`,
    }));
    if (stored?.stored === true) return evidence;
  } catch { /* Never propagate backend details to an issuance response. */ }
  throw new Error('required issuer audit failed, evidence withheld');
}
