import type { Address } from '@agenticprimitives/types';
import { activateVaultIfNeeded, activateInteractionsIfNeeded, type Auth, type Via } from './onboarding';
import { assignDefaultArchetype } from './default-archetype';
import { ORG_INTERACTIONS_SESSION_LEAF_TTL_SECONDS } from '../lib/delegation';

export async function readyStudioBusiness(org: Address, via: Via, auth?: Auth) {
  if (!auth?.token) return { ok: false as const, error: 'Reconnect with Home to prepare the organization vault.' };
  const bound = await activateVaultIfNeeded(org, via, auth);
  if (!bound.ok) return bound;
  const storage = await activateInteractionsIfNeeded(
    org,
    via,
    auth,
    false,
    ORG_INTERACTIONS_SESSION_LEAF_TTL_SECONDS,
  );
  if (!storage.ok) return storage;
  const playbook = await assignDefaultArchetype(org, 'org', auth.token);
  if (!playbook.ok)
    return { ok: false as const, error: playbook.reason ?? 'The organization playbook could not be verified.' };
  return storage;
}
