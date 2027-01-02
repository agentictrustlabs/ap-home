// A person's first public name, claimed on this chain by their own account: the credential they signed in with signs,
// the claim is sponsored. One function, so the Naming page's card and the one-OK sheet (/approve-name) do the same thing.
import type { Address } from '@agenticprimitives/types';
import { claimName } from '../connect-client';
import { signHashFor, type Via } from './onboarding';

export async function claimPersonName(agent: Address, via: Via, token: string | null, label: string, onStep?: (step: string) => void) {
  const signHash = await signHashFor(via, agent, token ? { token } : undefined);
  return claimName(agent, signHash, label, (s) => onStep?.(s));
}
