// AN APP ASKS TO UPDATE A PERSON'S PROFILE, AND GETS THEM BACK: `/approve-profile?app=<client_id>&return=<uri>&name=<full name>[&first=&last=&about=]`.
// The person typed the change in the app; this Home shows what would change, once, and saves it on their OK with the
// profile form's own save. The app never writes a profile and is given nothing to write one with. The app and the way
// back are checked exactly as a naming request is (`namingAppRequest`): a registered client, and one of its registered
// redirect addresses. Only the name a person goes by and the line about them can be asked for here: not an email, not
// a photo, and never the public name, which is permanent and set once at `/approve-name`.
import type { RelyingApp } from '../whitelabel/schema';
import { namingAppRequest } from './naming-return';

type Client = Pick<RelyingApp, 'client_id' | 'name' | 'redirect_uris'>;

/** The longest first or last name taken. Together they fit what a sign-in hands an app (80). */
export const MAX_NAME_PART = 40;
/** The longest line about a person the profile keeps (profile-store `MAX_ABOUT_CHARS`). */
export const MAX_ABOUT = 300;

/** What the app asked to set. A key that is absent is left as it is; `about: ''` clears the line. A name is never cleared. */
export interface ProfileFieldsAsked { firstName?: string; lastName?: string; about?: string }
export interface ApproveProfileRequest { clientId: string; appName: string; returnTo: string; fields: ProfileFieldsAsked }

/** One line of plain text: no control characters, no markup brackets, runs of space made one, cut to `max`. */
export function plainLine(raw: string | null | undefined, max: number): string {
  return (raw ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();
}

/** A full name as first and last: the last word is the last name, and one word is a first name alone. */
export function splitFullName(full: string): { firstName: string; lastName: string } {
  const words = plainLine(full, MAX_NAME_PART * 2 + 1).split(' ').filter(Boolean);
  const lastName = words.length > 1 ? words.pop()! : '';
  return { firstName: words.join(' ').slice(0, MAX_NAME_PART).trim(), lastName: lastName.slice(0, MAX_NAME_PART) };
}

export function approveProfileRequest(search: string, apps: readonly Client[], brand?: string): ApproveProfileRequest | null {
  const asked = namingAppRequest(search, apps, brand);
  if (!asked) return null;
  const q = new URLSearchParams(search);
  const fields: ProfileFieldsAsked = {};
  // `first` and `last` say exactly where the name divides; `name` alone is divided at its last word.
  if (q.has('first') || q.has('last')) {
    const first = plainLine(q.get('first'), MAX_NAME_PART), last = plainLine(q.get('last'), MAX_NAME_PART);
    if (first) { fields.firstName = first; if (q.has('last')) fields.lastName = last; }
  } else if (q.has('name')) {
    const { firstName, lastName } = splitFullName(q.get('name') ?? '');
    if (firstName) { fields.firstName = firstName; fields.lastName = lastName; }
  }
  if (q.has('about')) fields.about = plainLine(q.get('about'), MAX_ABOUT);
  // Nothing it may ask for was asked: no request at all.
  if (!Object.keys(fields).length) return null;
  return { clientId: asked.clientId, appName: asked.appName, returnTo: asked.returnTo, fields };
}

type Contact = { firstName?: string; lastName?: string; about?: string };
const fullName = (c: Contact) => [c.firstName, c.lastName].map((s) => (s ?? '').trim()).filter(Boolean).join(' ');

/** The profile's contact with the asked fields set, and every other field exactly as it was. */
export function applyProfileFields<T extends Contact>(contact: T, fields: ProfileFieldsAsked): T {
  const next: T = { ...contact };
  if (fields.firstName !== undefined) next.firstName = fields.firstName;
  if (fields.lastName !== undefined) { if (fields.lastName) next.lastName = fields.lastName; else delete next.lastName; }
  if (fields.about !== undefined) { if (fields.about) next.about = fields.about; else delete next.about; }
  return next;
}

export interface ProfileChange { key: 'name' | 'about'; label: string; before: string; after: string }
/** Only what would change, as the person reads it: before and after. Empty when the profile already says all of it. */
export function profileChanges(contact: Contact, fields: ProfileFieldsAsked): ProfileChange[] {
  const next = applyProfileFields(contact, fields);
  const rows: ProfileChange[] = [
    { key: 'name', label: 'Name', before: fullName(contact), after: fullName(next) },
    { key: 'about', label: 'About you', before: (contact.about ?? '').trim(), after: (next.about ?? '').trim() },
  ];
  return rows.filter((r) => r.before !== r.after);
}

export type ApproveProfileView = 'invalid' | 'not-ready' | 'loading' | 'unreadable' | 'unchanged' | 'confirm' | 'saved';
/** Which of its faces the sheet shows. `contact` is the profile as read: undefined while reading, null when it could not be read. */
export function approveProfileView(s: { request: ApproveProfileRequest | null; address: string | null | undefined; hasSession: boolean;
  contact: Contact | null | undefined; saved: boolean }): ApproveProfileView {
  if (!s.request) return 'invalid';
  if (s.saved) return 'saved';
  if (!s.address || !s.hasSession) return 'not-ready';
  if (s.contact === undefined) return 'loading';
  if (s.contact === null) return 'unreadable';
  return profileChanges(s.contact, s.request.fields).length ? 'confirm' : 'unchanged';
}

/** The way back, saying what happened: `profile=saved`, or `profile=unchanged` when it already said all of it. */
export function profileReturnUrl(returnTo: string, outcome: 'saved' | 'unchanged'): string {
  const url = new URL(returnTo);
  url.searchParams.set('profile', outcome);
  return url.href;
}
