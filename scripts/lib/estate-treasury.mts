// The estate agent's own treasury, and estate payments from it — the pure half of scripts/estate-treasury.mts
// (arguments, what is already true on chain, what is left to do). No key, no RPC: the script reads and signs, this
// decides, and the tests drive it with plain values.
import type { Address, Hex } from 'viem';
import { estateIdOfTreasury, toAprimUnits } from '../../apps/home/src/lib/estate-services';

/** The treasury is salt 3 over the estate's interactions key: beside the two service agents (salt 0, 1) and the
 *  estate agent (salt 2), same custodian, same factory. Deterministic, so a re-run finds the one it made. */
export const TREASURY_SALT = 3n;
export const ESTATE_AGENT_SALT = 2n;

/** Exit codes, as the sibling scripts use them. */
export const EXIT = { ok: 0, failed: 1, usage: 2, notReady: 3 } as const;

export interface Options {
  estate: string;
  gate: Address | null;
  /** APrim units (6 decimals). */
  dailyCap: bigint;
  limit: bigint;
  run: boolean;
  servicesJsonFile: string | null;
}

export const USAGE = 'usage: estate-treasury.mts --estate <id> [--gate 0x…] [--daily-cap 1000] [--limit 100000] [--services-json <file>] [--check | --run]';

/** Read the command line. `--check` is the default; `--run` writes. Throws a one-line message on a bad argument. */
export function parseOptions(argv: readonly string[]): Options {
  const known = new Set(['--estate', '--gate', '--daily-cap', '--limit', '--services-json', '--check', '--run']);
  const valued = new Set(['--estate', '--gate', '--daily-cap', '--limit', '--services-json']);
  const got = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!known.has(a)) throw new Error(`unknown argument ${JSON.stringify(a)}`);
    if (valued.has(a)) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      got.set(a, v); i++;
    } else got.set(a, '');
  }
  if (got.has('--check') && got.has('--run')) throw new Error('--check and --run are exclusive');
  const estate = got.get('--estate') ?? '';
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(estate)) throw new Error('--estate <id> is required (the estate id, e.g. front-range-faith)');
  const gateRaw = got.get('--gate');
  if (gateRaw !== undefined && (!/^0x[0-9a-fA-F]{40}$/.test(gateRaw) || BigInt(gateRaw) === 0n)) throw new Error('--gate must be the Home\'s payment gate address (0x…40 hex, not zero)');
  const amount = (flag: string, fallback: string): bigint => {
    const v = got.get(flag) ?? fallback;
    let u: bigint;
    try { u = toAprimUnits(v); } catch { throw new Error(`${flag} is whole APrim, e.g. ${fallback}`); }
    if (u >= 1n << 128n) throw new Error(`${flag} is too large`);
    return u;
  };
  return {
    estate,
    gate: gateRaw ? (gateRaw.toLowerCase() as Address) : null,
    dailyCap: amount('--daily-cap', '1000'),
    limit: amount('--limit', '100000'),
    run: got.has('--run'),
    servicesJsonFile: got.get('--services-json') ?? null,
  };
}

/** The `charteredUnder` edge's status on `AgentRelationship` (NONE … REVOKED). */
export const EDGE_STATUS = ['NONE', 'PROPOSED', 'CONFIRMED', 'ACTIVE', 'REVOKED'] as const;

/** What is true on chain, as the script read it. `payments` is null when there is no estate-services config. */
export interface State {
  estateAgentDeployed: boolean;
  treasury: Address;
  treasuryDeployed: boolean;
  profileRegistered: boolean;
  /** `atl:agentType` is `treasury`. */
  typedTreasury: boolean;
  /** 0 NONE · 1 PROPOSED · 2 CONFIRMED · 3 ACTIVE · 4 REVOKED */
  edgeStatus: number;
  payments: null | {
    balance: bigint;
    /** `EstateCredits.estates(estateIdOfTreasury(treasury))`; treasury zero = not configured. */
    onChain: { treasury: Address; gate: Address; dailyCap: bigint; onlyKind: Hex };
    allowance: bigint;
  };
}

export type Step =
  | 'deploy-treasury'
  | 'register-profile'
  | 'declare-treasury-type'
  | 'propose-edge'
  | 'confirm-edge'
  | 'activate-edge'
  | 'configure-payments'
  | 'set-allowance';

const ZERO32 = `0x${'0'.repeat(64)}`;
const lc = (a: string) => a.toLowerCase();

export type Plan = { ok: true; steps: Step[]; notes: string[]; dailyCap: bigint } | { ok: false; code: number; error: string };

/** The daily cap a first configuration gets when nobody chose one (whole APrim 1000, as the CLI's default). */
export const DEFAULT_DAILY_CAP = toAprimUnits('1000');

/** What payments are wanted. `null` for an amount means "leave it as it is on chain": the one-click build passes null
 *  for whatever the estate's declaration does not state, so a re-run never undoes a cap or allowance the estate set
 *  itself. A first configuration with no cap gets DEFAULT_DAILY_CAP; a null limit never touches the allowance. */
export interface Wanted { gate: Address | null; dailyCap: bigint | null; limit: bigint | null }

/** The cap `configure` is (or would be) called with: the wanted one, else the one already on chain for THIS treasury,
 *  else the default. */
export function effectiveDailyCap(state: State, dailyCap: bigint | null): bigint {
  if (dailyCap !== null) return dailyCap;
  const e = state.payments?.onChain;
  return e && BigInt(e.treasury) !== 0n && lc(e.treasury) === lc(state.treasury) ? e.dailyCap : DEFAULT_DAILY_CAP;
}

/**
 * What `--run` does from `state`, in order. The treasury first (deploy, type, the `ap:charteredUnder` edge — proposed
 * by the treasury, confirmed by the estate agent, activated); then, only with a gate, the payments: `configure` when
 * the gate, the cap or the kind differ, and the allowance when it is not exactly `limit`. Already true is skipped.
 */
export function plan(state: State, opts: Wanted): Plan {
  if (!state.estateAgentDeployed) {
    return { ok: false, code: EXIT.notReady, error: 'the estate agent is not deployed — run scripts/add-estate-agent.mts first; its treasury hangs under it' };
  }
  if (state.edgeStatus === 4) {
    return { ok: false, code: EXIT.failed, error: 'the treasury\'s charteredUnder edge to the estate agent was REVOKED — that is a decision on chain, not something to redo here' };
  }
  const steps: Step[] = [];
  const notes: string[] = [];
  if (!state.treasuryDeployed) steps.push('deploy-treasury');
  if (!state.profileRegistered) steps.push('register-profile');
  if (!state.typedTreasury) steps.push('declare-treasury-type');
  if (state.edgeStatus === 0) steps.push('propose-edge');
  if (state.edgeStatus <= 1) steps.push('confirm-edge');
  if (state.edgeStatus <= 2) steps.push('activate-edge');
  if (!opts.gate) {
    notes.push('no --gate: estate payments are left as they are');
    return { ok: true, steps, notes, dailyCap: effectiveDailyCap(state, opts.dailyCap) };
  }
  if (!state.payments) return { ok: false, code: EXIT.usage, error: '--gate needs the federation addresses: --services-json <file> or ESTATE_SERVICES_JSON' };
  const e = state.payments.onChain;
  const configured = BigInt(e.treasury) !== 0n;
  if (configured && lc(e.treasury) !== lc(state.treasury)) {
    return { ok: false, code: EXIT.failed, error: `EstateCredits already has this estate id configured by ${e.treasury}, not this treasury — nothing changed` };
  }
  const dailyCap = effectiveDailyCap(state, opts.dailyCap);
  const limit = opts.limit ?? state.payments.allowance;
  if (!configured || lc(e.gate) !== lc(opts.gate) || e.dailyCap !== dailyCap || lc(e.onlyKind) !== ZERO32) steps.push('configure-payments');
  if (opts.limit !== null && state.payments.allowance !== opts.limit) steps.push('set-allowance');
  if (opts.limit === null) notes.push(`the allowance is left as it is (${state.payments.allowance} units)`);
  if (limit === 0n) notes.push(opts.limit === 0n ? '--limit 0 revokes the allowance: the treasury pays nothing more' : 'the allowance is 0: the treasury pays nothing until it is raised (--limit)');
  if (dailyCap === 0n) notes.push('--daily-cap 0 stops all payments until it is raised again');
  if (state.payments.balance === 0n && limit > 0n && dailyCap > 0n) notes.push('the treasury holds no APrim yet: every covered payment fails until it is funded');
  return { ok: true, steps, notes, dailyCap };
}

/** The estate id the treasury configures: its own address, padded (EstateCredits refuses any other from it). */
export const estateIdFor = (treasury: Address): Hex => estateIdOfTreasury(treasury);

/** What the estate-services config says that disagrees with this treasury, said once each (never "fixed" silently). */
export function configFindings(credits: { treasury: Address | null; estateId: Hex } | null, treasury: Address): string[] {
  if (!credits) return ['the estate-services config has no `credits` block: add {"treasury": "' + treasury + '"} so the Home\'s gate and panel use this treasury'];
  const out: string[] = [];
  if (!credits.treasury) out.push(`credits.treasury is not set: set it to ${treasury}`);
  else if (lc(credits.treasury) !== lc(treasury)) out.push(`credits.treasury is ${credits.treasury}, not this estate agent's treasury ${treasury}`);
  if (lc(credits.estateId) !== lc(estateIdFor(treasury))) out.push(`credits.estateId is ${credits.estateId}; remove it so it defaults to ${estateIdFor(treasury)} (the treasury's own address)`);
  return out;
}
