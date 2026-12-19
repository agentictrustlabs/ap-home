// DEMO-PERSONA CUSTODY — the Home holds the seeded demo keys, so a demo user's home behaves like
// anyone else's.
//
// A demo persona (uupg's Nathan/David, the tracker's champions, New City's residents…) is a REAL
// on-chain Smart Agent whose custodian is a seeded EOA. Relying apps hold that key to mint the
// persona's site-login delegation — but at the PERSON'S OWN HOME every ceremony (enable vault
// storage, publish a directory listing, post in a discussion, claim a name) needs a custodian
// signature, and there is no wallet to give it: the demo apps' opener bridge only reaches as far as
// the tab it was opened from. So the persona hits a MetaMask prompt it can never satisfy.
//
// The fix is to put the key where the ceremonies are. `DEMO_PERSONA_KEYS` is a Home-side secret
// listing the demo SAs and their custodian keys; a Home session for one of those SAs can have the
// server sign digests for it — the same zero-prompt shape a KMS-custodied (Google/email) home has,
// working in any tab with no relying app in the loop. Every signature is still checked on-chain
// (ERC-1271 against the SA), so nothing about the trust story changes: the custodian signed.
//
// This is standard across demo apps BY CONSTRUCTION: the registry is keyed by Smart Agent, so any
// app whose demo users are these SAs gets it with no app-side code. Paste the same
// `demo-personas.secret.json` the apps use.
//
// Boundaries, deliberately narrow:
//   · Only a development estate with DEMO_PERSONAS_ENABLED="true" can access a roster. Keys alone enable
//     nothing: a roster pasted into a Home that never said "this estate has demo people" stays inert.
//   · A caller can only ever sign as the SA in its OWN verified Home session — never another's.
//   · Only the listed SAs resolve; anything else falls through to the real wallet path.
//   · Demo keys only. A real user's custody NEVER lives here — that stays in their wallet, passkey,
//     or the KMS custodian derived from their credential.
import { privateKeyToAccount } from 'viem/accounts';
import type { Hex } from '@agenticprimitives/types';
import type { Env } from './server-broker';

export type DemoPersona = {
  handle: string;
  sa: string;
  name?: string;
  blurb?: string;
  /** Public roster grouping and relying-app access notices; each app enforces its own ceiling. */
  demoGroup?: string;
  publicOnlyClients?: string[];
  archetypeId?: string;
  /** Orgs this demo person custodies, carried through from the app seeds (uupg's alliance gates
   *  read it). Opaque here — the Home stores and returns it, it never interprets it. */
  custodies?: { sa: string; name: string }[];
  /** The persona's key holds a role beyond its own account (a chain's governance or deployer key, a naming service's
   *  custodian, a town treasury's). Its custodian signs nothing through the persona routes unless the deployment
   *  also sets DEMO_PERSONA_SYSTEM_SIGNING=true. Set in the roster entry; never inferred. */
  systemRole?: boolean;
  privateKey: Hex;
};

/** Accepts the apps' seed shape `{handle: {sa, eoaPrivateKey, name}}` AND a flat
 *  `{"0x<sa>": "0x<privateKey>"}` map, so either can be pasted into the secret. */
function parseRegistry(raw: string | undefined): Map<string, DemoPersona> {
  const out = new Map<string, DemoPersona>();
  if (!raw) return out;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return out; }
  if (!parsed || typeof parsed !== 'object') return out;
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === 'string') {
      if (/^0x[0-9a-fA-F]{40}$/.test(key) && /^0x[0-9a-fA-F]{64}$/.test(value)) {
        out.set(key.toLowerCase(), { handle: key.toLowerCase(), sa: key.toLowerCase(), privateKey: value as Hex });
      }
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const v = value as { sa?: string; eoaPrivateKey?: string; privateKey?: string; name?: string; blurb?: string; demoGroup?: string; publicOnlyClients?: string[]; archetypeId?: string; custodies?: { sa: string; name: string }[]; systemRole?: unknown };
    if (typeof v.sa !== 'string' || (v.systemRole !== undefined && typeof v.systemRole !== 'boolean')) continue;
    const sa = v.sa.toLowerCase();
    const pk = v.eoaPrivateKey ?? v.privateKey ?? '';
    if (!/^0x[0-9a-f]{40}$/.test(sa) || !/^0x[0-9a-fA-F]{64}$/.test(pk)) continue;
    out.set(sa, { handle: key, sa, name: v.name, blurb: v.blurb, demoGroup: typeof v.demoGroup === 'string' ? v.demoGroup : undefined, archetypeId: typeof v.archetypeId === 'string' ? v.archetypeId : undefined, publicOnlyClients: Array.isArray(v.publicOnlyClients) ? v.publicOnlyClients.filter((x): x is string => typeof x === 'string') : undefined, custodies: Array.isArray(v.custodies) ? v.custodies : undefined, ...(v.systemRole === true ? { systemRole: true } : {}), privateKey: pk as Hex });
  }
  return out;
}

/** THE ROSTER IS TWO SECRETS, MERGED (2026-11-01). `DEMO_PERSONA_KEYS` is a hidden Vercel secret: it cannot be read
 *  back, so adding a persona to it means re-typing every persona — and a roster rebuilt from local files silently drops
 *  the ones whose keys live elsewhere (seedreader's, for one). `DEMO_PERSONA_KEYS_EXTRA` takes new personas on their
 *  own, in either shape. It is ADDITIVE ONLY: an address already in `DEMO_PERSONA_KEYS` keeps that entry (the extra
 *  secret can never replace or re-key an existing persona), and a malformed extra secret adds nothing. */
// An independently managed additional roster preserves both unreadable existing Vercel secrets.
export function mergeRegistries(primary: string | undefined, extra: string | undefined, additional?: string, isl?: string, family?: string, steward?: string): Map<string, DemoPersona> {
  const out = parseRegistry(primary);
  for (const raw of [extra, additional]) for (const [sa, p] of parseRegistry(raw)) if (!out.has(sa)) out.set(sa, p);
  // A new scientist must not shadow another team's existing sign-in handle. Nor may the estate's demo steward
  // (DEMO_PERSONA_KEYS_STEWARD, aims-w2 B1): additive only.
  for (const raw of [isl, family, steward]) for (const [sa, p] of parseRegistry(raw)) if (!out.has(sa) && ![...out.values()].some((existing) => existing.handle.toLowerCase() === p.handle.toLowerCase())) out.set(sa, p);
  return out;
}

/** Are the demo-persona routes on for this deployment? Only when the deployment says so in words — the value is
 *  EXACTLY "true", untrimmed and case-sensitive (`" true "`, `"TRUE"`, `"1"` are off) — and the presence of keys is
 *  not consent (audit 2026-12-02 CR-5). The value is the estate declaration's (`estates/<id>.estate.json`
 *  `homeSettings`, spec 448 §D), written to the Home by the builder; `check:estate-shape` fails a production estate
 *  that declares it on. */
export function demoPersonasEnabled(env: Env): boolean {
  // Enforce the deployment boundary at runtime too. An omitted or malformed stage never enables a public key.
  return env.ESTATE_STAGE === 'development' && env.DEMO_PERSONAS_ENABLED === 'true';
}

/** May this persona's custodian sign through any Home route? The estate decides
 *  (`DEMO_PERSONA_SYSTEM_SIGNING`, exactly "true", declared per estate — on for every development estate): with it on,
 *  every roster persona signs; with it off, a persona whose roster entry carries `systemRole` (data, kept) does not. */
export function demoPersonaMaySign(env: Env, persona: DemoPersona): boolean {
  if (!demoPersonasEnabled(env)) return false;
  if (env.DEMO_PERSONA_SYSTEM_SIGNING === 'true') return true;
  // Two handles can use the same custodian. Restrict that key across the whole merged roster.
  return !persona.systemRole && !listDemoPersonas(env).some((entry) =>
    entry.systemRole && entry.privateKey.toLowerCase() === persona.privateKey.toLowerCase());
}

let cached: { raw: string | undefined; extra: string | undefined; additional: string | undefined; isl: string | undefined; family: string | undefined; steward: string | undefined; map: Map<string, DemoPersona> } | null = null;
const NONE: Map<string, DemoPersona> = new Map();
function registry(env: Env): Map<string, DemoPersona> {
  if (!demoPersonasEnabled(env)) return NONE;
  if (!cached || cached.raw !== env.DEMO_PERSONA_KEYS || cached.extra !== env.DEMO_PERSONA_KEYS_EXTRA || cached.additional !== env.DEMO_PERSONA_KEYS_ADDITIONAL || cached.isl !== env.DEMO_PERSONA_KEYS_ISL || cached.family !== env.DEMO_PERSONA_KEYS_FAMILY || cached.steward !== env.DEMO_PERSONA_KEYS_STEWARD) {
    cached = { raw: env.DEMO_PERSONA_KEYS, extra: env.DEMO_PERSONA_KEYS_EXTRA, additional: env.DEMO_PERSONA_KEYS_ADDITIONAL, isl: env.DEMO_PERSONA_KEYS_ISL, family: env.DEMO_PERSONA_KEYS_FAMILY, steward: env.DEMO_PERSONA_KEYS_STEWARD, map: mergeRegistries(env.DEMO_PERSONA_KEYS, env.DEMO_PERSONA_KEYS_EXTRA, env.DEMO_PERSONA_KEYS_ADDITIONAL, env.DEMO_PERSONA_KEYS_ISL, env.DEMO_PERSONA_KEYS_FAMILY, env.DEMO_PERSONA_KEYS_STEWARD) };
  }
  return cached.map;
}

/** The demo persona custodying `sa`, or null when this Home holds no key for it. Also accepts a
 *  handle (`nathan`) so an app can name a demo account without knowing its address. */
export function demoPersonaFor(env: Env, saOrHandle: string): DemoPersona | null {
  const k = saOrHandle.toLowerCase();
  const byAddress = registry(env).get(k);
  if (byAddress) return byAddress;
  for (const p of registry(env).values()) if (p.handle.toLowerCase() === k) return p;
  return null;
}

/** Every demo account this Home can act for (roster rendering — callers must not leak the key). */
export function listDemoPersonas(env: Env): DemoPersona[] {
  return [...registry(env).values()];
}

/** EIP-191 personal_sign over the RAW 32-byte digest — the same recovery a wallet produces
 *  (`AgentAccount._verifyEcdsa` accepts raw-or-EIP-191), so delegations, userOps and
 *  authorizations all verify unchanged. */
export async function signDigestAsDemoPersona(env: Env, persona: DemoPersona, digest: Hex): Promise<Hex> {
  if (!demoPersonaMaySign(env, persona)) throw new Error('demo signing disabled for this account');
  return privateKeyToAccount(persona.privateKey).signMessage({ message: { raw: digest } });
}

/** The custodian EOA address — PUBLIC (it's the on-chain custodian of the person's SA, and a deploy
 *  ceremony needs it as `custodians: [...]`). Derived from the key; the key itself never leaves. */
export function demoCustodianAddress(persona: DemoPersona): string {
  return privateKeyToAccount(persona.privateKey).address;
}

/** EIP-712 typed-data signature by the demo persona's custodian EOA. Used by relying apps whose
 *  ceremonies sign structured data rather than a raw digest (e.g. demo-web-pro's custody schedule/apply
 *  quorum slots). Same custodian, same on-chain authority; the key just lives here instead of a wallet. */
// Integer-typed EIP-712 fields (uint*/int*) arrive as decimal STRINGS over JSON (BigInt isn't
// JSON-serializable); viem's signTypedData wants BigInt. Walk the `types` graph and coerce them back.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function coerceEip712Value(value: any, type: string, types: Record<string, { name: string; type: string }[]>): any {
  if (type.endsWith(']')) {
    const base = type.slice(0, type.lastIndexOf('['));
    return Array.isArray(value) ? value.map((v) => coerceEip712Value(v, base, types)) : value;
  }
  if (types[type]) {
    const out: Record<string, unknown> = {};
    for (const f of types[type]) out[f.name] = coerceEip712Value(value?.[f.name], f.type, types);
    return out;
  }
  if (/^u?int\d*$/.test(type) && (typeof value === 'string' || typeof value === 'number')) {
    return BigInt(value);
  }
  return value;
}

export async function signTypedDataAsDemoPersona(
  env: Env,
  persona: DemoPersona,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  typedData: { domain: any; types: any; primaryType: string; message: any },
): Promise<Hex> {
  if (!demoPersonaMaySign(env, persona)) throw new Error('demo signing disabled for this account');
  const types = typedData.types as Record<string, { name: string; type: string }[]>;
  const message = coerceEip712Value(typedData.message, typedData.primaryType, types) as Record<string, unknown>;
  // Drop EIP712Domain from `types` (viem derives it) and coerce a stringified chainId back to a number.
  const domain = { ...typedData.domain };
  if (typeof domain.chainId === 'string') domain.chainId = Number(domain.chainId);
  return privateKeyToAccount(persona.privateKey).signTypedData({ domain, types, primaryType: typedData.primaryType, message });
}
