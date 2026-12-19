// D-P0-1. The runtime may consult a production enrollment. Only an operator
// can establish it after checking the full inventory and the proposed delta.
export interface OidcBindingEnv {
  ESTATE_STAGE?: string;
  CHAIN_ID: string;
  AGENT_ACCOUNT_FACTORY?: string;
  SUBJECT_SA_MAP?: { get(key: string): Promise<string | null>; put(key: string, value: string): Promise<void> };
}

const account = (s: unknown): s is string =>
  typeof s === 'string' && /^0x[0-9a-fA-F]{40}$/.test(s) && !/^0x0{40}$/.test(s);

export function validOidcSubject(value: unknown): value is string {
  // The scoped map hashes issuer NUL subject. Never admit an ambiguous tuple.
  return typeof value === 'string' && !!value.trim() && !value.includes('\0');
}

export async function checkOidcBinding(env: OidcBindingEnv, key: string, derived: string): Promise<string | null> {
  const map = env.SUBJECT_SA_MAP;
  const production = env.ESTATE_STAGE === 'production';
  if (!account(derived) || (production && (
    !map || !account(env.AGENT_ACCOUNT_FACTORY) || !/^[1-9]\d*$/.test(env.CHAIN_ID)
      || !Number.isSafeInteger(Number(env.CHAIN_ID))
  ))) throw new Error('subject mapping unavailable');
  if (!map) return null;
  const prior = await map.get(key);
  if (prior === null) {
    // A missing row could mean that the entire estate map was lost. First-use
    // enrollment on this path would silently accept any replacement root.
    if (production) throw new Error('subject mapping unavailable');
    await map.put(key, derived);
  } else if (!account(prior) || prior.toLowerCase() !== derived.toLowerCase()) {
    return 'Stored identity and derived account disagree. Stop and verify the custody root before retrying.';
  }
  return null;
}
