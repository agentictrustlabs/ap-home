// WHOSE CONNECTOR — one decision for every connector and workspace tool (Gmail, Drive, Calendar, GitHub, external MCP,
// Build). A principal is taken from verified evidence, never from an argument:
//   - an ACT: the presented mandate's delegator (verified by the harness before the invoker runs); a `holder` argument
//     that names anyone else is refused;
//   - a READ: the run's verified asker, or an agent the asker STEWARDS on evidence the chain confirms (the
//     organization's stewardship grant — `stewardshipOver`, the same test a Library write uses). A presented mandate
//     is NOT evidence on a read (a read step is never verified against one), and an argument naming anyone else is
//     refused before any credential is loaded.
// Audit 2026-12-02 CR-4 / P3b-2.

export interface HolderStanding {
  /** The run's verified asker (the session's subject, or the agent itself on an unattended run). Absent ⇒ no read. */
  asker: string | undefined;
  /** Is `asker` a steward of `owner` on chain-confirmed evidence? Absent ⇒ only the asker's own connector reads. */
  stewardOf?: (asker: string, owner: string) => Promise<boolean>;
}

const isAddress = (s: unknown): s is string =>
  typeof s === 'string' && /^0x[0-9a-fA-F]{40}$/.test(s) && !/^0x0{40}$/.test(s);

async function addressOf(raw: string, resolveName?: (name: string) => Promise<string | null>): Promise<string> {
  if (isAddress(raw)) return raw.toLowerCase();
  if (!raw || /^0x[0-9a-f]*$/i.test(raw) || !resolveName) return '';
  const resolved = await resolveName(raw).catch(() => null);
  return isAddress(resolved) ? resolved.toLowerCase() : '';
}

/** May `standing.asker` READ `holder`'s connector or records? Throws (no credential is loaded) when not. */
export async function assertReadableBy(holder: string, standing: HolderStanding, what: string): Promise<void> {
  const asker = (standing.asker ?? '').toLowerCase();
  if (!isAddress(asker)) throw new Error(`no verified asker — ${what} is read only for the person (or agent) asking`);
  if (!isAddress(holder)) throw new Error('a connector read requires a valid holder address');
  const h = holder.toLowerCase();
  if (h === asker) return;
  const steward = standing.stewardOf ? await standing.stewardOf(asker, h).catch(() => false) : false;
  if (steward !== true) throw new Error(`${what} belongs to ${h}, not to you (${asker}) — a read is yours, or an agent's you steward; naming another holder is not authority`);
}

/**
 * The holder of a connector call. `act`: the mandate decides (and must be present). Otherwise: the argument, else
 * `fallback` (the asker, or the addressee for a workspace/org connector), then the read standing test.
 */
export async function connectorHolder(opts: {
  args: Record<string, unknown>;
  argName?: string;
  act: boolean;
  mandate: { wire?: { delegator?: string } } | null;
  fallback: string | undefined;
  standing: HolderStanding;
  resolveName?: (name: string) => Promise<string | null>;
  what: string;
}): Promise<{ address: `0x${string}`; raw: string }> {
  const arg = opts.argName ?? 'holder';
  const named = opts.args[arg];
  if (named !== undefined && typeof named !== 'string') throw new Error('invalid connector holder');
  if (opts.act) {
    const fromMandate = opts.mandate?.wire?.delegator;
    if (!isAddress(fromMandate)) throw new Error(`${opts.what}: an act needs its holder's mandate — none was presented`);
    const raw = String(named ?? fromMandate).trim();
    const address = await addressOf(raw, opts.resolveName);
    if (!address) throw new Error(`whose ${opts.what}? — name the holder (${arg})`);
    if (fromMandate.toLowerCase() !== address) throw new Error(`the mandate is ${fromMandate}'s, but the ${opts.what} asked for is ${address}'s — an act on a connector is authorized by its holder`);
    return { address: address as `0x${string}`, raw };
  }
  const raw = String(named ?? opts.fallback ?? opts.standing.asker ?? '').trim();
  const address = await addressOf(raw, opts.resolveName);
  if (!address) throw new Error(`whose ${opts.what}? — name the holder (${arg})`);
  await assertReadableBy(address, opts.standing, opts.what);
  return { address: address as `0x${string}`, raw };
}
