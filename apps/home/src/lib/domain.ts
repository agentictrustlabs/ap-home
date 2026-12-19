// THE single source of demo-sso-next's deployment-domain config (ADR-0021).
// No other file in this app should hardcode a hostname or the name TLD — import
// from here. This module is deployment-specific BY DESIGN and must never be
// hoisted into packages/* (enforced by `pnpm check:no-domain-in-packages`).
//
// SSO/A2A split (spec 232): the human SSO home is `<handle>.impact-agent.me`
// (this app); the agent's A2A endpoint is a separate domain
// `<handle>.impact-agent.io` (the demo-a2a Worker). Names live under the typed
// roots (`.me .org .team .svc …`, spec 346) — a person is `<label>.me`.

import { LEGACY_TLDS, isAgentTld, parseAgentName, parseSubdomainLabel } from '@agenticprimitives/agent-naming';
import { PERMISSIONLESS_SUBREGISTRIES } from './chain';

/** Registrable Connect SSO domain — each person's home is a single-label subdomain. */
export const CONNECT_DOMAIN = process.env.NEXT_PUBLIC_CONNECT_DOMAIN || 'impact-agent.me';
/** Registrable A2A domain (served by demo-a2a, not this app) — for display/links. */
export const A2A_DOMAIN = process.env.NEXT_PUBLIC_A2A_DOMAIN || 'impact-agent.io';
/** The root a BARE label denotes: the person root (`alice` → `alice.me`, served at `alice.<zone>`). Every other
 *  agent type is named under its own typed root. The untyped `.impact` root this used to default to was retired
 *  2026-11-10 — the naming package refuses it (`unknown_tld`), so nothing here may produce or expect one. */
export const AGENT_NAME_PARENT = knownRoots(process.env.NEXT_PUBLIC_AGENT_NAME_PARENT || '')[0] ?? 'me';

/** A comma list of roots, keeping only the ones the naming package knows. A deployment whose variable still lists a
 *  retired root (`me,impact`) would otherwise hash an unknown root and throw on every bare-label lookup the moment
 *  the pin moves; a name under a retired root is not a name, so the entry is dropped and said so once. */
function knownRoots(list: string): string[] {
  const listed = list.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const known = listed.filter((r) => isAgentTld(r) || (LEGACY_TLDS as readonly string[]).includes(r));
  if (known.length !== listed.length) console.warn(`[domain] NEXT_PUBLIC_AGENT_NAME_PARENT(S) lists a root that is not a naming root (retired or unknown): "${list}" — ignored; remove it from the deployment's variables.`);
  return known;
}

/** Spec 288. Mirror the unconfigured edge in next.config.mjs for pairing and server-side vault routing. */
export const DEMO_EDGE_ORIGIN_DEFAULT = process.env.NEXT_PUBLIC_DEMO_EDGE_ORIGIN?.trim().replace(/\/+$/, '') || 'https://edge.invalid';

/** THIS DEPLOYMENT'S VAULT SERVER ID — the `server` every record-scope grant the Home issues names, and the
 *  `vaultId` a person signs in the vault-key ceremony. The vault (`VAULT_SERVER_ID` on `apps/vault`) and the
 *  runtime hold the SAME value; a second deployment on the same chain (spec 399 — a product repo's own estate)
 *  names its own, so a grant made to one estate's vault never satisfies another's. Unset ⇒ `demo-mcp`, the id
 *  Ring 0's estates were provisioned under. */
export const VAULT_SERVER_ID = process.env.NEXT_PUBLIC_VAULT_SERVER_ID || 'demo-mcp';

/** THE HOME MCP's origin (spec 397) — the Worker Claude.ai connects to as a custom connector, which then puts the
 *  person's question to their own agent under the `ask-as-me` wire. One constant: the whitelabel config registers
 *  `${HOME_MCP_ORIGIN}/oauth/callback` as the `home-mcp` client's redirect URI, and the front door prints
 *  `${HOME_MCP_ORIGIN}/mcp` as the connector URL — a deployment that runs its own Worker sets
 *  `NEXT_PUBLIC_HOME_MCP_ORIGIN` once. A new installation must choose its own callback host. */
function homeMcpOrigin(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(value)) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  const host = url.hostname.replace(/\.$/, '');
  if (host === 'invalid' || host.endsWith('.invalid')) return undefined;
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(host);
  if (loopback ? process.env.NODE_ENV !== 'development' : url.protocol !== 'https:') return undefined;
  return url.origin;
}
export const HOME_MCP_ORIGIN = homeMcpOrigin(process.env.NEXT_PUBLIC_HOME_MCP_ORIGIN);

/** Alias kept for existing imports. */
export const CENTRAL_AUTH_DOMAIN = CONNECT_DOMAIN;
/** Platform (apex) Connect origin — landing + bootstrap default. */
export const PLATFORM_AUTH_ORIGIN = `https://${CONNECT_DOMAIN}`;

/** The ONE origin this Home is known by to everything outside it.
 *
 *  A Home can be reachable at more than one host — faithnet.me and www.faithnet.me both serve it, with no
 *  redirect between them. Relying apps allowlist exactly one, so which host you happened to be on decided
 *  whether sign-out could come back: field-web accepts a return only from `https://www.faithnet.me`, and a
 *  person signing out from the apex was handed to field-web and left there, signed out, on an app they
 *  were not using.
 *
 *  Unset ⇒ no canonicalisation (today's behaviour). Deployed Homes set it. */
export const HOME_ORIGIN = process.env.NEXT_PUBLIC_HOME_ORIGIN || '';

/** Single-label subdomain of `baseDomain` (alice.impact-agent.me → alice). The
 *  apex, nested labels, `www`, and non-matching hosts → null. */
export function parseAgentSubdomain(hostname: string, baseDomain: string = CONNECT_DOMAIN): string | null {
  return parseSubdomainLabel(hostname, baseDomain, ['www']);
}

/** The handle this page serves on a personal subdomain, else null (apex / pages.dev / localhost). */
export function subdomainHandle(): string | null {
  if (typeof window === 'undefined') return null;
  return parseAgentSubdomain(window.location.hostname);
}

/** Personal SSO origin for a label (alice → https://alice.impact-agent.me). */
export function personalAuthOrigin(label: string): string {
  return `https://${label}.${CONNECT_DOMAIN}`;
}

/** The person name for a label (alice → alice.me). */
export function agentNameForLabel(label: string): string {
  return `${label}.${AGENT_NAME_PARENT}`;
}

/**
 * The roots whose names take the BARE host `<label>.<zone>` on this deployment
 * (`NEXT_PUBLIC_AGENT_NAME_PARENTS`; more than one only while an estate serves a second bare root, e.g. `me,agent`).
 * A label denotes at most ONE home: the claim route refuses a label that is taken under any listed root, so
 * resolving the candidates in order is a lookup over one well-defined key, not a fallback between mechanisms.
 * Defaults to just `AGENT_NAME_PARENT`.
 */
export const AGENT_NAME_PARENTS: readonly string[] = ((r) => (r.length > 0 ? r : [AGENT_NAME_PARENT]))(knownRoots(process.env.NEXT_PUBLIC_AGENT_NAME_PARENTS || AGENT_NAME_PARENT));

/** The candidate full names a bare label may resolve to, typed-first. */
export function candidateNamesForLabel(label: string): string[] {
  const l = nameLabel(label);
  return AGENT_NAME_PARENTS.map((p) => `${l}.${p}`);
}

/**
 * The typed suffixes the claim flow may offer (spec 346 §4) — every claim is under one of them.
 *
 * DERIVED, not declared: a suffix is claimable exactly when this chain has a provisioned root for it —
 * which is what `permissionlessSubregistries` in the deployment JSON records (`AddTypedRoots.s.sol` writes
 * it). A hand-set `NEXT_PUBLIC_CLAIMABLE_TLDS` remains as an override for a deployment that wants to offer
 * fewer, but it can no longer be the reason a provisioned root is invisible: `.svc` existed on chain with a
 * root at `0xeBe1…74A2` and the Home would not offer it, because a separate list had never been updated
 * (2026-09-03 — the same drift as the contracts table, one layer up).
 */
const DECLARED_TLDS: readonly string[] = (process.env.NEXT_PUBLIC_CLAIMABLE_TLDS || '').split(',').map((s) => s.trim()).filter(Boolean);
const PROVISIONED_TLDS: readonly string[] = Object.keys(PERMISSIONLESS_SUBREGISTRIES).filter((t) => !!PERMISSIONLESS_SUBREGISTRIES[t]);
export const CLAIMABLE_TLDS: readonly string[] = DECLARED_TLDS.length ? DECLARED_TLDS.filter((t) => PROVISIONED_TLDS.includes(t)) : PROVISIONED_TLDS;

/** Parse a name with the agent-naming grammar, or null when it is not a typed/legacy name at all. */
function parsedOrNull(name: string) {
  try {
    return parseAgentName(name);
  } catch {
    return null;
  }
}

/** The label of a name (alice.demo.agent → alice; alice → alice; rpedersen.me → rpedersen; vault.svc@x.org → vault). */
export function nameLabel(name: string): string {
  const p = parsedOrNull(name);
  if (p && (p.kind === 'canonical' || p.kind === 'scoped')) return p.handle!.label;
  return (
    name
      .trim()
      .toLowerCase()
      .replace(new RegExp(`\\.${AGENT_NAME_PARENT.replace(/\./g, '\\.')}$`), '')
      .replace(/\.+$/, '')
      .split('.')[0] ?? ''
  );
}

/** A name as the naming service will be asked for it — already-qualified names UNCHANGED.
 *
 *  The two lookup routes each carried `n.endsWith('.impact') ? n : n + '.impact'`, which appended the
 *  legacy parent to any name that did not already end in it. A typed name became `phone-6115.me.impact`,
 *  resolved to nothing, and every typed home reported "No home named …" on its own subdomain and could
 *  not sign in by name (2026-09-01). It also hardcoded the literal parent instead of this deployment's.
 *
 *  The grammar already knows the difference, so ask it: anything `parseAgentName` accepts — canonical
 *  (`x.me`), scoped (`x.svc@y.org`) or legacy (`x.demo.agent`) — is qualified and is used as
 *  given. Only a BARE label takes this deployment's person root. A dotted string the grammar rejects is
 *  returned untouched: it resolves to nothing, which is the honest answer for a malformed name and
 *  better than inventing a third name out of it.
 */
export function qualifiedAgentName(raw: string): string {
  const n = raw.trim().toLowerCase().replace(/\.+$/, '');
  if (!n) return n;
  const p = parsedOrNull(n);
  if (p) return p.normalized;
  return n.includes('.') ? n : `${n}.${AGENT_NAME_PARENT}`;
}

/** The root a NEW person claim goes under: `.me`. (It was "`.me` once claimable, else the legacy parent"; there is
 *  no legacy parent to fall to — a deployment without a `.me` root refuses the claim, `subregistryForTld`.) */
export const NEW_PERSON_TLD: string = 'me';

/** Normalize any name/label to a full name for a NEW claim: a typed name stays typed (normalized); anything else
 *  is read as a label and becomes `<label>.<NEW_PERSON_TLD>`. To find the home an EXISTING label denotes, resolve
 *  `candidateNamesForLabel` instead (`resolveHomeNameForLabel` in connect-client). */
export function toAgentName(nameOrLabel: string): string {
  const n = nameOrLabel.trim().toLowerCase();
  const p = parsedOrNull(n);
  if (p && (p.kind === 'canonical' || p.kind === 'scoped')) return p.normalized;
  return `${nameLabel(n)}.${NEW_PERSON_TLD}`;
}

/** The deployment's agent directory (spec 346 §7 registry URN) the Studio lists agents in — e.g.
 *  `urn:ap:registry:faithnet-agents`. Absent ⇒ the directory listing row says the directory is not set up. */
export const AGENT_REGISTRY_URN = process.env.NEXT_PUBLIC_AGENT_REGISTRY_URN || '';

/** The skills registry (skills-a2a) that serves domain archetypes and their compiled definitions.
 *  The Home READS from it — the corpus is where a domain author's SKILL.md contracts live, and reading
 *  them is what makes an edit there change what an agent does here (agent-rules:
 *  one-capability-model-generates-both). Never written to from the Home. */
export const SKILLS_REGISTRY_ORIGIN =
  process.env.NEXT_PUBLIC_SKILLS_REGISTRY || 'https://skills-a2a-production.richardpedersen3.workers.dev';

/** Which skills CONTEXTS this Home offers archetypes from, in order. `agentic-trust` is the upper (a
 *  treasury is not a domain concept); the white-label domain follows; `gc` is the Global.Church domain (the
 *  gc/* skills through the global-church executor, spec 426 — `gap-steward` pickable on Behaviour → Playbook
 *  since 2026-10-06). The configured list determines what is offered here. */
export const SKILLS_CONTEXTS = (process.env.NEXT_PUBLIC_SKILLS_CONTEXTS || 'agentic-trust,faith,gc')
  .split(',').map((s) => s.trim()).filter(Boolean);

/**
 * THIS ESTATE'S NAME ON THE CHAIN — `<label>.estate`, the agent that IS this estate (ap-town's manifest
 * carries the same name as `estateName`). A person's agent declares it in `atl:estate`, and a relying app
 * reads it to know WHICH Home to send that person to: on a chain with more than one estate, a name
 * resolves everywhere, and signing in at the wrong Home mints a different Smart Agent for the same
 * credential. The NAME is what travels because it is stable — the Home's URL lives on that estate agent's
 * `atl:homepage` and can move.
 *
 * Unset ⇒ this Home declares nothing, and a reader is told the estate is unknown rather than guessing.
 */
export const ESTATE_NAME = (process.env.NEXT_PUBLIC_ESTATE_NAME || '').trim().toLowerCase();

/** The town's naming service (ap-town spec 430 N2): where a visitor reads names and is sent HERE to claim or change
 *  one. A hand-off arrives as `?claim=<label>&tld=<tld>&return=<url>`; the return is honoured only for this origin —
 *  a Home never bounces a person to an arbitrary URL after they sign. */
export const TOWN_NAMING_ORIGIN = (process.env.NEXT_PUBLIC_TOWN_NAMING_ORIGIN || 'https://names.faithnet.io').replace(/\/+$/, '');
export function townReturnUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try { const u = new URL(raw); return u.origin === TOWN_NAMING_ORIGIN ? u.toString() : null; } catch { return null; }
}
