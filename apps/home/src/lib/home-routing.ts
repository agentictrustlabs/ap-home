// Spec 470 §7.1. Deployment policy applies on EVERY device, including a fresh
// browser and recovery. No cookie or local preference can opt anyone into disclosure.
export function homeRoutingPolicy(value: string | undefined): 'legacy' | 'owner-choice' {
  if (!value || value === 'legacy') return 'legacy';
  if (value === 'owner-choice') return value;
  throw Error('NEXT_PUBLIC_HOME_ROUTING must be legacy or owner-choice');
}
export const OWNER_CHOOSES_HOME_ROUTE = homeRoutingPolicy(process.env.NEXT_PUBLIC_HOME_ROUTING) === 'owner-choice';

// Routing alone never changes existing credential behavior. A private trial
// must also disable the public declaration, including on a fresh device.
export function privateHomeCredentials(value: string | undefined, ownerChoice: boolean): boolean {
  if (!value || value === 'automatic') return false;
  if (value !== 'private') throw Error('NEXT_PUBLIC_HOME_CREDENTIALS must be automatic or private');
  if (!ownerChoice) throw Error('Private credentials require NEXT_PUBLIC_HOME_ROUTING=owner-choice');
  return true;
}
export const PRIVATE_HOME_CREDENTIALS = privateHomeCredentials(process.env.NEXT_PUBLIC_HOME_CREDENTIALS, OWNER_CHOOSES_HOME_ROUTE);

/** No automated declaration in owner-choice mode. A deliberate operation can
 * publish an empty route, leave the same route alone or clear this Home's route.
 * Never silently replace another estate or clear an unknown value. */
export function routeChange(mode: 'automatic' | 'publish' | 'withdraw', current: string | null, estate: string,
  ownerChoice = OWNER_CHOOSES_HOME_ROUTE): 'deny' | 'unchanged' | 'write' {
  if (!estate || mode === 'automatic' && ownerChoice || mode !== 'automatic' && !ownerChoice) return 'deny';
  if (mode === 'automatic') return current === estate ? 'unchanged' : 'write';
  if (current === null || current !== '' && current !== estate) return 'deny';
  return current === (mode === 'withdraw' ? '' : estate) ? 'unchanged' : 'write';
}
