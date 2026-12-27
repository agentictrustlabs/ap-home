import { emailHash } from '../lib/kv-indexer';

// Display only. The credential endpoint checks the session and custody before
// the form opens. A signed-in email is never evidence for the federation issuer.
export async function matchingSignInEmail(
  token: string, agent: string, entered: string | undefined, saved: () => Promise<string[]>,
): Promise<string | undefined> {
  try {
    const part = token.split('.')[1]!;
    const { sub, principal } = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
    if (!/^eip155:[1-9][0-9]*:0x[0-9a-f]{40}$/i.test(agent) || sub?.toLowerCase() !== agent.toLowerCase() ||
        principal?.kind !== 'oidc' || principal.role !== 'custody-grade') return;
    const digest = /^email#([a-f0-9]{64})$/.exec(principal.id)?.[1];
    if (!digest) return;
    const match = async (value?: string) => {
      const email = value?.trim().toLowerCase();
      if (email && email.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) && await emailHash(email) === digest) return email;
    };
    // A fresh sign-in can finish before its private profile has been saved.
    const fresh = await match(entered);
    if (fresh) return fresh;
    for (const address of await saved()) {
      const found = await match(address);
      if (found) return found;
    }
  } catch { /* A missing hint never prevents manual entry. */ }
}
