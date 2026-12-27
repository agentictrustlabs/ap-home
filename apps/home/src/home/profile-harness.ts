// THE PROFILE FORM'S GOVERNED CORE, through the harness — spec 361 I4, fifth family.
//
// The form wrote the whole document straight to the vault; the Ask could not touch a profile at all.
// Both now enter at `/harness/ask`, and neither asks for a signature: the record is the person's own,
// written under their own session, so the capability is declared SELF-ACTING (`ToolSpec.selfAuthorized`)
// and the receipt records `self` as the basis rather than a mandate that never happened.
//
// WHAT THE FORM GAINS by converging: the write is a MERGE, so a partial save can no longer delete the
// fields it did not name; the email is checked before it is stored; and the act leaves a receipt like
// every other act, where before it left nothing at all.
import type { Address } from '@agenticprimitives/types';
import { readValue } from '@agenticprimitives/ontology';
import { NO_HARNESS_AGENT } from '@ap-home/shared';
import { saveImpactProfile, type ImpactStoredProfile } from '../profile-store';
import type { AskReply } from './ask';
import { ensureCsrfToken, csrfHeaders } from '../csrf';

const j = async (r: Response) => (await r.json().catch(() => ({}))) as Record<string, unknown>;

/** The scalar fields this capability holds. `location` stays with the form's own writer: it is a
 *  structured value with its own precision rules, and a flat merge would flatten what it means. */
export type ProfileFields = Partial<Record<
  'firstName' | 'lastName' | 'email' | 'phone' | 'organizationName' | 'organizationCountry' | 'city' | 'country',
  string
>>;

export async function profileThroughHarness(input: {
  person: Address;
  fields: ProfileFields;
  session: { token: string };
}): Promise<{ ok: true; changed: string[]; harness?: false } | { ok: false; error: string }> {
  const { person, fields, session } = input;
  const named = Object.entries(fields).filter(([, v]) => String(v ?? '').trim());
  if (!named.length) return { ok: true, changed: [] };
  const args = Object.fromEntries(named.map(([k, v]) => [k, String(v).trim()]));
  // A SCREEN KNOWS ITS OWN INTENT (spec 361): the form supplies its plan, so no model re-derives what a
  // person typed into labelled boxes. The sentence is what the same act sounds like out loud.
  const plan = { steps: [{ toolId: 'profile.contact.update', args }] };
  await ensureCsrfToken();
  const res = await fetch('/a2a/harness/ask', {
    method: 'POST', credentials: 'include',
    headers: { 'content-type': 'application/json', ...csrfHeaders() },
    body: JSON.stringify({
      session: session.token, addressee: person.toLowerCase(),
      // THE PERSON'S OWN WORDS: what they typed into the form, value by value. The capability reads a change back
      // ("Keep it?") when its values are not in the words of the ask (audit P4-4); the names of the fields alone
      // never are, so every save with a value came back as a prompt the form cannot answer.
      message: `update my profile: ${Object.entries(args).map(([k, v]) => `${k} ${v}`).join('; ')}`, plan,
    }),
  });
  const body = (await j(res)) as { reply?: AskReply; code?: string; error?: string; detail?: string };
  // This estate runs no harness agent, by its own word: there is no capability to run and no receipt to leave.
  if (res.status === 503 && body.code === NO_HARNESS_AGENT) return { ok: true, changed: [], harness: false };
  const reply = body.reply;
  if (reply?.kind === 'done') {
    const r = reply.result as { changed?: string[] } | null;
    return { ok: true, changed: r?.changed ?? Object.keys(args) };
  }
  // The refusal a person can act on — "that is not an email address" — never a generic save failure.
  const why = reply?.kind === 'refused' ? reply.error : (body.detail ?? body.error ?? `unexpected reply ${reply?.kind ?? 'nothing'}`);
  return { ok: false, error: why };
}

const SCALARS = ['firstName', 'lastName', 'email', 'phone', 'organizationName', 'organizationCountry', 'city', 'country'] as const;

/** The profile form's save. The document is written first, whole: on an estate with no harness agent that write IS the
 *  save. Everywhere else the capability then merges the same fields, and its refusal is the save's. */
export async function saveProfileForm(input: { person: Address; profile: ImpactStoredProfile; session?: { token: string } | null }): Promise<void> {
  const { person, profile, session } = input;
  const contact = (profile.contact ?? {}) as Record<string, unknown>;
  // Before anything is written: a bad email is where somebody's mail goes. The capability checks it too, after the write.
  const email = typeof contact.email === 'string' ? contact.email.trim() : '';
  if (email) {
    const read = readValue('EmailAddress', email);
    if (!read.ok) throw new Error(`"${read.said}" ${read.because} — give it in full, like name@example.org`);
  }
  await saveImpactProfile(person, profile);
  if (!session?.token) return;
  const fields: ProfileFields = {};
  for (const k of SCALARS) {
    const v = contact[k];
    if (typeof v === 'string' && v.trim()) fields[k] = v;
  }
  const through = await profileThroughHarness({ person, fields, session });
  if (!through.ok) throw new Error(through.error);
}
