// HOME-PORT-1. Rebuild a revocation pointer from a signed app-held wire.
// No authority to skip consent or renew a session follows from possessing it.
import { parsePortableGrant } from '../../src/lib/portable-grant-client';
import { verifyDelegation } from '../_lib/verify-delegation';
import type { Env } from '../_lib/server-broker';

export async function recoverAppGrant(env: Env, person: string, clientId: string, input: unknown) {
  const parsed = parsePortableGrant(person, input);
  if (!parsed || parsed.client.clientId !== clientId) return null;
  if (parsed.until <= Date.now()) return 'ended' as const;
  const { template, delegation, ref: restoredRef } = parsed.restore;
  try {
    const result = await verifyDelegation(env, delegation);
    if (!result.ok) return result.reason === 'delegation is revoked' ? 'ended' as const : null;
    if (result.digest !== restoredRef) return null;
    return { clientId, template, delegate: delegation.delegate, delegation, restoredRef };
  } catch {
    return null;
  }
}
