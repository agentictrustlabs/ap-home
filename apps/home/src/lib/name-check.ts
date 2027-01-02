// CAN THIS NAME BE CLAIMED? — the answer's shape and its words, shared by the naming service that decides
// (server/connect/name-check.ts) and every page that shows it. `message` is one sentence for the person choosing a
// name; `detail`, when there is one, is the naming service's own technical wording, for the full Naming page only.
export type NameCheckReason =
  | 'invalid'              // not a label at all
  | 'reserved'             // a label no name may take
  | 'taken'                // somebody holds it
  | 'internet_domain'      // the name is a registered internet domain, and its holder has not said it is this owner's
  | 'domain_email_needed'  // the label is an internet domain; the claim needs a verified email there
  | 'already_named'        // this owner has used their one name
  | 'not_sold'             // this Home does not give names under that ending
  | 'not_covered'          // nothing pays for it (known only for a signed-in person; never returned by the public check)
  | 'unavailable';         // could not be checked. Never "free".

export interface NameCheck { label: string; name: string; claimable: boolean; reason: NameCheckReason | null; message: string; detail?: string }

const MESSAGES: Record<NameCheckReason, (name: string) => string> = {
  invalid: () => 'A name is 3 to 63 letters, numbers or hyphens, and cannot start or end with a hyphen. Choose another name.',
  reserved: (n) => `${n} is set aside and can't be used as a name here. Choose another name.`,
  taken: (n) => `${n} is already somebody's name. Choose another name.`,
  internet_domain: (n) => `${n} is already a website address on the internet, so it can't be used as a name here. Choose another name.`,
  domain_email_needed: (n) => `${n} matches a website address on the internet, so it needs extra proof that it is yours. Choose another name.`,
  already_named: () => 'You already have a public name, and it cannot be changed.',
  not_sold: (n) => `${n} can't be set as a name here.`,
  not_covered: (n) => `${n} can't be paid for here just now.`,
  unavailable: (n) => `We couldn't check ${n} just now. Try again in a moment.`,
};

export const nameCheckMessage = (reason: NameCheckReason | null, name: string): string =>
  reason ? MESSAGES[reason](name) : `${name} is free.`;

export const nameCheckOf = (label: string, name: string, reason: NameCheckReason | null, detail?: string): NameCheck =>
  ({ label, name, claimable: reason === null, reason, message: nameCheckMessage(reason, name), ...(detail ? { detail } : {}) });

/** What a page holds while it asks, and after. */
export type NameCheckState = { state: 'idle' } | { state: 'checking' } | { state: 'answered'; check: NameCheck };

/** Ask the naming service. A failed or malformed answer is "could not check", never "free". */
export async function fetchNameCheck(label: string, owner?: string | null, fetchFn: typeof fetch = fetch): Promise<NameCheck> {
  const could = nameCheckOf(label, label, 'unavailable');
  try {
    const r = await fetchFn(`/connect/name-check?name=${encodeURIComponent(label)}${owner ? `&owner=${encodeURIComponent(owner)}` : ''}`, { cache: 'no-store' });
    const b = (await r.json()) as Partial<NameCheck>;
    if (typeof b.claimable !== 'boolean' || typeof b.message !== 'string' || typeof b.name !== 'string') return could;
    if (b.claimable && (!r.ok || b.reason != null)) return could;
    return { label: String(b.label ?? label), name: b.name, claimable: b.claimable, reason: (b.reason ?? null) as NameCheckReason | null, message: b.message, ...(typeof b.detail === 'string' ? { detail: b.detail } : {}) };
  } catch { return could; }
}

/** What the one-OK sheet does with an answer: OK only on a yes; "could not check" is neither yes nor a refusal. */
export const approveNameState = (check: NameCheck | null): 'checking' | 'free' | 'taken' | 'unknown' =>
  !check ? 'checking' : check.claimable ? 'free' : check.reason === 'unavailable' ? 'unknown' : 'taken';
