// HOME-PORT-1. Rebuild a revocation pointer from a signed app-held wire.
// No authority to skip consent or renew a session follows from possessing it.
import { ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import type { Address } from '@agenticprimitives/types';
import { CONTRACTS } from '../../src/lib/chain';
import { askAsMeCaveats, siteCaveats } from '../../src/lib/delegation';
import { wireValidUntil } from '../../src/lib/consent-terms';
import { getClient, getClientDelegateFor, clientAllowsTemplate } from '../../src/lib/oidc-clients';
import { whitelabel } from '../../src/whitelabel/config';
import { verifyDelegation, type IncomingDelegation } from '../_lib/verify-delegation';
import type { Env } from '../_lib/server-broker';
import { wireRef } from '../oidc/app-grant-row';

export async function recoverAppGrant(env: Env, person: string, clientId: string, input: unknown) {
  if (!input || typeof input !== 'object' || Object.keys(input).some(k => !['template', 'ref', 'delegation'].includes(k))) return null;
  const { template, ref, delegation: d } = input as { template?: string; ref?: string; delegation?: IncomingDelegation };
  if (!d || (template !== 'site-login' && template !== 'ask-as-me') || typeof ref !== 'string' || !/^0x[\da-f]{64}$/i.test(ref)) return null;
  if (typeof d.delegator !== 'string' || d.delegator.toLowerCase() !== person || typeof d.delegate !== 'string' ||
      !/^0x[\da-f]{40}$/i.test(d.delegate) || d.authority !== ROOT_AUTHORITY ||
      typeof d.signature !== 'string' || !/^0x(?:[\da-f]{2}){1,4096}$/i.test(d.signature) ||
      typeof d.salt !== 'string' || !/^(?:0|[1-9]\d{0,77})$/.test(d.salt) || BigInt(d.salt) >= (1n << 256n) ||
      !Array.isArray(d.caveats) || d.caveats.length !== 3) return null;
  // A wire signs a delegate address. Never guess among
  // clients with the same key, or learn an app's address from the request.
  const clients = whitelabel.relyingApps.filter(c => clientAllowsTemplate(c, template) &&
    getClientDelegateFor(c, template).toLowerCase() === d.delegate.toLowerCase());
  if (clients.length !== 1 || clients[0]?.client_id !== clientId || getClient(clientId) !== clients[0]) return null;
  try {
    const until = wireValidUntil(d, CONTRACTS.timestampEnforcer);
    if (!until || !Number.isSafeInteger(until)) return null;
    const caveats = template === 'site-login' ? siteCaveats(until / 1000) : askAsMeCaveats(until / 1000, person as Address);
    if (!caveats.every((expected, i) => {
      const c = d.caveats[i];
      return c && c.enforcer.toLowerCase() === expected.enforcer.toLowerCase() && c.terms.toLowerCase() === expected.terms.toLowerCase() &&
        (c.args === undefined || c.args === '0x');
    })) return null;
    // Reconstruct from accepted fields only. The supplied digest is checked
    // against this estate's chain id and manager before any RPC.
    const delegation = { delegator: d.delegator, delegate: d.delegate, authority: ROOT_AUTHORITY, caveats, signature: d.signature, salt: d.salt };
    const restoredRef = wireRef(delegation);
    if (restoredRef !== ref.toLowerCase()) return null;
    if (until <= Date.now()) return 'ended' as const;
    const result = await verifyDelegation(env, delegation);
    if (!result.ok) return result.reason === 'delegation is revoked' ? 'ended' as const : null;
    if (result.digest !== restoredRef) return null;
    return { clientId, template, delegate: d.delegate, delegation, restoredRef };
  } catch {
    return null;
  }
}
