import { ROOT_AUTHORITY, hashDelegation } from '@agenticprimitives/delegation';
import type { Address } from '@agenticprimitives/types';
import { CHAIN_ID, CONTRACTS } from './chain';
import { askAsMeCaveats, siteCaveats, type DelegationWire } from './delegation';
import { wireValidUntil } from './consent-terms';
import { clientAllowsTemplate, getClient, getClientDelegateFor } from './oidc-clients';
import { whitelabel } from '../whitelabel/config';

// The wire signs a delegate address. A shared site key proves no particular
// client authorized it. Keep these revocation-only rows out of every app's
// OIDC namespace and show the owner the address instead of an app name.
export function portableGrantClient(template: string, delegate: string, ref: string) {
  if ((template !== 'site-login' && template !== 'ask-as-me') || !/^0x[\da-f]{40}$/i.test(delegate) ||
      /^0x0{40}$/i.test(delegate) || !/^0x[\da-f]{64}$/i.test(ref)) return null;
  const clients = whitelabel.relyingApps.filter(c => clientAllowsTemplate(c, template) &&
    getClientDelegateFor(c, template).toLowerCase() === delegate.toLowerCase());
  if (clients.length === 1 && getClient(clients[0]!.client_id) === clients[0]) {
    return { clientId: clients[0]!.client_id, name: clients[0]!.name, shared: false };
  }
  const clientId = 'shared-site:' + ref.toLowerCase();
  if (template !== 'site-login' || clients.length < 2 || getClient(clientId)) return null;
  return { clientId, name: 'Shared site permission', shared: true };
}

/** Local preview and server intake use the same exact scope, domain and field
 * allowlist. The server must separately confirm signature and revocation. */
export function parsePortableGrant(person: string, input: unknown) {
  if (!input || typeof input !== 'object' || Object.keys(input).some(k => !['template', 'ref', 'delegation'].includes(k))) return null;
  const { template, ref, delegation: d } = input as { template?: string; ref?: string; delegation?: DelegationWire };
  if (!d || (template !== 'site-login' && template !== 'ask-as-me') || typeof ref !== 'string' || !/^0x[\da-f]{64}$/i.test(ref)) return null;
  if (typeof d.delegator !== 'string' || d.delegator.toLowerCase() !== person || typeof d.delegate !== 'string' ||
      !/^0x[\da-f]{40}$/i.test(d.delegate) || d.authority !== ROOT_AUTHORITY ||
      typeof d.signature !== 'string' || !/^0x(?:[\da-f]{2}){1,4096}$/i.test(d.signature) ||
      typeof d.salt !== 'string' || !/^(?:0|[1-9]\d{0,77})$/.test(d.salt) || BigInt(d.salt) >= (1n << 256n) ||
      !Array.isArray(d.caveats) || d.caveats.length !== 3) return null;
  const client = portableGrantClient(template, d.delegate, ref);
  if (!client) return null;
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
    const restoredRef = hashDelegation({ ...delegation, salt: BigInt(delegation.salt) }, CHAIN_ID, CONTRACTS.delegationManager);
    if (restoredRef !== ref.toLowerCase()) return null;
    return { client, until, restore: { template, delegation, ref: restoredRef } };
  } catch { return null; }
}

export type PortableGrant = NonNullable<ReturnType<typeof parsePortableGrant>>;
