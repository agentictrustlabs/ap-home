// Only these three public text predicates can be proposed. No vault fields,
// call data, addresses, or signer configuration cross this boundary.
export const publicNameFields = [
  { key: 'displayName', label: 'Public name', limit: 80 },
  { key: 'description', label: 'About you', limit: 280 },
  { key: 'siteUrl', label: 'Website', limit: 256 },
] as const;
export type PublicNameKey = (typeof publicNameFields)[number]['key'];
export interface PublicNameProposal {
  kind: 'public-name';
  name: string;
  changes: Partial<Record<PublicNameKey, string>>;
}

export function publicNameProposal(input: unknown): PublicNameProposal | { error: string } {
  const body = input as Record<string, unknown> | null;
  if (body?.kind !== 'public-name' || Object.keys(body).some((k) => !['kind', 'name', 'changes'].includes(k)))
    return { error: 'Only public name changes are allowed.' };
  const { name, changes } = body;
  if (typeof name !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.me$/.test(name))
    return { error: 'Use your exact .me name.' };
  if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length)
    return { error: 'Choose a public field to update.' };
  const out: PublicNameProposal = { kind: 'public-name', name, changes: {} };
  for (const [key, value] of Object.entries(changes)) {
    const field = publicNameFields.find((f) => f.key === key);
    if (!field) return { error: 'Unknown public name field.' };
    if (typeof value !== 'string' || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(value))
      return { error: `${field.label} must be one line of plain text.` };
    const text = value.trim();
    if (text.length > field.limit) return { error: `${field.label} must fit within ${field.limit} characters.` };
    if (field.key === 'siteUrl' && text) {
      try {
        const url = new URL(text);
        if (!/^https:\/\/[^/]/i.test(text) || /[\s\\]/.test(text) || url.username || url.password) throw Error();
      } catch {
        return { error: 'Use a public https:// website without sign-in details.' };
      }
    }
    out.changes[field.key] = text; // An explicit empty value clears the current field.
  }
  return out;
}

// Private per-person review defaults. These booleans are never signature
// authority. A proposal may contain fewer fields than the person's defaults.
export type PublicNameChoices = Record<PublicNameKey, boolean>;
export const noPublicFields: PublicNameChoices = { displayName: false, description: false, siteUrl: false };

export function reviewDefaults(response: Record<string, unknown>, owner: string): PublicNameChoices | null {
  const value = response.defaults;
  if (response.ok !== true || response.owner !== owner.toLowerCase()) throw Error('Wrong review owner');
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== publicNameFields.length ||
      publicNameFields.some(({ key }) => typeof (value as Record<string, unknown>)[key] !== 'boolean'))
    throw Error('Unknown review preferences');
  return value as PublicNameChoices;
}

export function initialChoices(proposal: PublicNameProposal, defaults: PublicNameChoices | null): PublicNameChoices {
  const next = { ...(defaults ?? noPublicFields) };
  for (const { key } of publicNameFields) {
    if (proposal.changes[key] === undefined) continue;
    // A clear always needs to be selected explicitly, even if updates normally default on.
    next[key] = !!proposal.changes[key] && (defaults === null || defaults[key]);
  }
  return next;
}

export function selectedChanges(proposal: PublicNameProposal, current: Record<PublicNameKey, string>,
  choices: PublicNameChoices): PublicNameProposal['changes'] {
  const changes: PublicNameProposal['changes'] = {};
  for (const { key } of publicNameFields) {
    const value = proposal.changes[key];
    if (choices[key] === true && value !== undefined && value !== current[key]) changes[key] = value;
  }
  return changes;
}
