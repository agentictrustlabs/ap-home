// A plain sign-in needs the policy without importing the provisioning code.
import type { CoachedGame } from './coaches';

export interface ClientDefaults {
  /** The coach every person connecting from this app gets, per game — a SERVICE, by typed name. One per game. */
  coaches: Array<{ game: CoachedGame['id']; service: string }>;
  /**
   * A MONEY ACCOUNT, made in the ceremony when the person has none. The card room's tables settle from a
   * person-treasury; a person who arrived without one met "Set up your stake" on the first table they opened
   * and had to be sent back here. Creating it is the same ceremony the treasuries page runs (one account
   * custodied by the person's own credential, gas sponsored), narrated as a step here. It GRANTS the app
   * nothing — the buy-in mandate is still the person's to sign, by name, before a single coin moves.
   */
  treasury?: boolean;
  family?: boolean;
  /** The archetype a household this client FOUNDS starts with, instead of the estate default (household-steward).
   *  Its digest must also be pinned in `agentic.lock.json#definitions` or the runtime keeps the bare harness. */
  householdArchetype?: { context: string; archetype: string };
  /** False: a plain sign-in founds NO household even though the client founds them (`family`). The app runs Home's
   *  /household-setup approval when the person asks for one (Family Field, since 2026-11-28: every plain sign-in used
   *  to create an unnamed "Our family" household the person never asked for). */
  foundOnSignIn?: boolean;
  personalBirthright?: boolean;
}

/** By OIDC client id. The card room is the one app with default coaches today: Bob for hold'em, Carol for canasta. */
export const CLIENT_DEFAULTS: Record<string, ClientDefaults> = {
  'family-field': { coaches: [], family: true, foundOnSignIn: false, personalBirthright: true, householdArchetype: { context: 'wanderwell', archetype: 'wanderwell-household' } },
  'family-field-join': { coaches: [], personalBirthright: true },
  pokernight: { coaches: [{ game: 'poker', service: 'bob-coach.svc' }, { game: 'canasta', service: 'carol-coach.svc' }], treasury: true },
};
