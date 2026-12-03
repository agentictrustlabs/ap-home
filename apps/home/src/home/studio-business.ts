import type { Address } from '@agenticprimitives/types';
import type { EnrollReq } from '../components/onboarding/useEnrollReq';
import { activateVaultIfNeeded, activateInteractionsIfNeeded, type Auth, type Via } from './onboarding';
import { assignDefaultArchetype } from './default-archetype';
import { ORG_INTERACTIONS_SESSION_LEAF_TTL_SECONDS } from '../lib/delegation';

/** /oidc/grant records the organization's approved stewardship delegation on the person's link.
 *  The channels route reads that link to present the proof when assigning the organization's playbook. */
export async function submitOrganizationGrant(
  enroll: Pick<EnrollReq, 'aud' | 'template' | 'orgBase' | 'purpose'>,
  existingOrg: Address | undefined,
  organization: Record<string, unknown>,
  via: Via,
  auth: Auth | undefined,
  submit: () => Promise<string>,
  onProgress?: (label: string) => void,
): Promise<string> {
  if (enroll.aud !== 'wanderwell-studio' || enroll.template !== 'org-create' || !enroll.orgBase ||
      (existingOrg && enroll.purpose !== 'wanderwell-studio-recovery')) return submit();

  if (!auth?.token) throw new Error('Reconnect with Home to prepare the organization vault.');
  const org = organization.orgAgent as Address;
  const proof = organization.stewardshipDelegation as { delegator?: string; delegate?: string } | undefined;
  if (!org || !organization.person || !proof || proof.delegator?.toLowerCase() !== org.toLowerCase() ||
      proof.delegate?.toLowerCase() !== String(organization.person).toLowerCase()) {
    throw new Error('Home did not receive the organization’s stewardship grant for the connected person.');
  }

  onProgress?.('Preparing the business vault…');
  const bound = await activateVaultIfNeeded(org, via, auth);
  if (!bound.ok) throw new Error(bound.error);
  const storage = await activateInteractionsIfNeeded(org, via, auth, false, ORG_INTERACTIONS_SESSION_LEAF_TTL_SECONDS);
  if (!storage.ok) throw new Error(storage.error);

  const code = await submit();
  onProgress?.('Installing the business playbook…');
  const playbook = await assignDefaultArchetype(org, 'org', auth.token);
  if (!playbook.ok) throw new Error(playbook.reason ?? 'The organization playbook could not be verified.');
  return code;
}
