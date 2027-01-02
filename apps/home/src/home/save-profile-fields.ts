// SAVE A FEW PROFILE FIELDS, AS THE PROFILE FORM SAVES THEM. The record is read fresh, the named fields are set, and
// the whole is handed to the profile form's own save (`saveProfileForm`: the vault write, then the governed merge and
// its receipt). Nothing here is another way to write a profile; it is the form's way with fewer fields typed.
import type { Address } from '@agenticprimitives/types';
import { loadImpactProfile, InteractionsNotEnabledError, type ImpactContactProfile } from '../profile-store';
import { saveProfileForm } from './profile-harness';
import { activateInteractionsIfNeeded, isKmsVia, type Via } from './onboarding';
import { applyProfileFields, type ProfileFieldsAsked } from '../lib/profile-return';

/**
 * Read the person's profile contact. A person whose private storage was never turned on has it turned on here: silently
 * when `mayPrompt` is false and their credential can do that without them, and with their credential's own prompt when
 * the call comes from a click (`mayPrompt`).
 */
export async function readProfileContact(person: Address, via: Via, session: { token: string }, mayPrompt: boolean): Promise<ImpactContactProfile> {
  try {
    return (await loadImpactProfile(person)).contact ?? {};
  } catch (e) {
    if (!(e instanceof InteractionsNotEnabledError) || (!mayPrompt && !isKmsVia(via))) throw e;
    if (!(await activateInteractionsIfNeeded(person, via, { token: session.token })).ok) throw e;
    return (await loadImpactProfile(person)).contact ?? {};
  }
}

/** Set the asked fields on the person's own profile and save it. Returns the contact as saved. */
export async function saveProfileFields(person: Address, fields: ProfileFieldsAsked, session: { token: string }): Promise<ImpactContactProfile> {
  const current = await loadImpactProfile(person);
  const contact = applyProfileFields(current.contact ?? {}, fields);
  await saveProfileForm({ person, profile: { ...current, contact }, session });
  return contact;
}
