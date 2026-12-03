// A DEMO PERSONA'S SIGNING SESSION, RENEWED AT SIGN-IN — the headless half of what a browser Home open does.
//
// A person's DEL-001 session leaf (person → the runtime's interactions-session key) lives 12 h
// (`PERSON_INTERACTIONS_SESSION_LEAF_TTL_SECONDS`), and only a browser Home renews it: `session.tsx` runs
// `activateInteractionsIfNeeded` on every open. Tools and gates sign in through `/connect/demo-signin` and never open a
// Home, so 12 h after a persona's last browser visit her agent could read none of her own records — every vault read
// answered `session_leaf_required`, and her payment ask said "You have no treasury" (found live 2026-12-02, alice).
//
// This is the SAME ceremony, run by the server for a demo persona whose key the Home already holds: read the object's
// `status`; if the grant is absent, stale, or its leaf lapsed, re-sign the interactions grant + a fresh leaf with the
// persona's key (`buildInteractionsGrantForScript` — the one builder, so no second scope list) and store them through the
// object's `grant` op under the persona's own Home session. The runtime verifies both ERC-1271 against her account, as
// it does for the browser. Demo personas only: a real person's leaf is signed by her own credential at her own Home.
import type { Address, Hex } from '@agenticprimitives/types';
import { buildInteractionsGrantForScript } from '../../src/lib/delegation';

export interface PersonaLeafPorts {
  /** POST an op on the principal's InteractionsDO (`/interactions/<principal>/<op>`) — `callInteractions`. */
  call: (op: string, body: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>;
  /** GET a runtime path (`/agent/interactions-session-key`). */
  get: (path: string) => Promise<{ ok?: boolean; address?: string }>;
  /** The persona's custodian key signing a raw digest. */
  signHash: (digest: Hex) => Promise<Hex>;
}

export type PersonaLeafOutcome = { renewed: true } | { renewed: false; current: true } | { renewed: false; error: string };

export async function renewPersonaSessionLeafIfLapsed(principal: Address, session: string, ports: PersonaLeafPorts): Promise<PersonaLeafOutcome> {
  const st = await ports.call('status', { session }).catch(() => null);
  const s = (st?.body ?? {}) as { granted?: boolean; current?: boolean; leafLive?: boolean | null };
  if (st && st.status < 400 && s.granted && s.current !== false && s.leafLive !== false) return { renewed: false, current: true };
  try {
    const built = await buildInteractionsGrantForScript(principal, ports.signHash, ports.get, 'person');
    if (!built.sessionLeaf) return { renewed: false, error: 'the runtime published no interactions-session key — no leaf to sign' };
    const put = await ports.call('grant', { session, delegation: built.grant, sessionLeaf: built.sessionLeaf });
    if (put.status >= 400 || put.body.ok !== true) return { renewed: false, error: String(put.body.error ?? `grant store refused (${put.status})`) };
    return { renewed: true };
  } catch (e) {
    return { renewed: false, error: e instanceof Error ? e.message : String(e) };
  }
}
