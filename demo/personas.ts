/** Public test identities only. Local signing requires a separately supplied private roster. */
import personas from './personas.json' with { type: 'json' };

export interface DemoOrg {
  /** The organization's Smart Agent. */
  sa: string;
  name: string;
}

export interface DemoPersona {
  /** Display name, as the Home reports it. */
  name: string;
  /** Their test Smart Agent address. */
  sa: string;
  /**
   * Organizations they CUSTODY. Each `sa` MUST differ from the person's `sa` (ADR-0046 —
   * `pnpm check:demo-person-org-distinct`). "His own SA" as the org is not an organization.
   *
   * Custody is not stewardship: it is credential-level control of the org's Smart Agent. Home's
   * vault gate requires a stewardship delegation as well, and these personas do not have one — so
   * `/connect/related-orgs` returns nothing for them and vault surfaces are unreachable until it is
   * minted. See `docs/upstream/mint-demo-stewardship.md` in the engage repo.
   */
  custodies: DemoOrg[];
  /** The custodian EOA's address. */
  eoaAddress?: string;
  /** Set when the tracker seed records a different Smart Agent than the Home reports. */
  saPerTracker?: string;
}

export const DEMO_PERSONAS: Readonly<Record<string, DemoPersona>> = personas as Record<string, DemoPersona>;

export type DemoHandle = keyof typeof DEMO_PERSONAS;

/** The public roster cannot sign. A caller must supply its private roster explicitly. */
export const SIGNABLE: readonly string[] = [];

export function privateKeyFor(handle: string, roster?: Record<string, { eoaPrivateKey?: string }>): string {
  const key = roster?.[handle]?.eoaPrivateKey;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`No private roster key for "${handle}".`);
  return key;
}

/** The personas that custody at least one organization. */
export const ORG_CUSTODIANS = Object.entries(DEMO_PERSONAS)
  .filter(([, p]) => p.custodies.length > 0)
  .map(([handle, p]) => ({ handle, ...p }));
