'use client';
// spec 275 — the member's Smart-Agent tree, split across the portal's dedicated areas:
//   /organizations→ OrganizationsManager   (orgs + each org's treasury)
//   /treasuries   → TreasuriesRollup        (every treasury, personal + org)
// Each agent is an on-chain SA with an EXACT name, custodied by the member's ROOT credential,
// created in one gasless prompt. Links are PRIVATE vault credentials (ADR-0025), read back from
// the same /connect/related-orgs vault (MAM-D7) via listManagedAgents.
import { useEffect, useState } from 'react';
import { ExplorerLink } from '../shared/ExplorerLink';
import { FleetLines } from './FleetLines';
import { fundThroughHarness } from '../../home/fund-harness';
import { createPublicClient, http, formatUnits } from 'viem';
import { baseSepolia } from 'viem/chains';
import { typedTldForKind, tldOfKind, createManagedAgent, nameManagedAgent, personSignHash, listManagedAgents, peekManagedAgents, invalidateRelatedOrgs, signsWithoutPrompt, type AgentKind, type ManagedAgent, type CreateManagedAgentResult } from '../../connect-client';
import { BusyButton } from '../shared/BusyButton';
import { PrimaryPayee } from './PrimaryPayee';
import { assignDefaultArchetype } from '../../home/default-archetype';
import { buyNameForNewAgent, kindNameIsBought } from '../../home/charter-name';
import { NAMING_COIN, namePrice } from '../../lib/naming-price';
import { emitControlEvent } from '../../home/control-plane';
import { activateVaultIfNeeded, activateInboxDeliveryIfNeeded, activateInteractionsIfNeeded, governanceGapWords, repairWorkspaceGovernance, signHashFor, type Via } from '../../home/onboarding';
import { governanceGaps, governorOf, WORKSPACE_GOVERNOR_RECORD, type GovernanceGrant } from '../../lib/workspace-governor';
import { setOrgLifecycleStatus } from '../../home/org-lifecycle';
import { orgStatusOf, STATUS_LABEL, type OrgSurface } from '../../lib/org-lifecycle';
import type { DelegationWire } from '../../lib/delegation';
import { ORG_INTERACTIONS_SESSION_LEAF_TTL_SECONDS } from '../../lib/delegation';
import { DELIVERY_SERVICE_SA } from '../../lib/inbox-delivery';
import { vaultReadWithDelegation, vaultWriteWithDelegation } from '../../lib/vault-client';
import { COINS, FUNDING_COIN, shown, type Coin } from '../../lib/coins';
import { CONTRACTS } from '../../lib/chain';
import { AddressChip } from '../shared/AddressChip';
import { BuildingIcon, LandmarkIcon, UserIcon } from '../shared/Icons';
import { useRegisteredName } from '../../lib/reverse-name';
import { ConnectTreasuryModal } from './ConnectTreasuryModal';
import { ConnectedHosts } from './ConnectedHosts';
import { agentClassOf, orgKindWordOf, creatableKinds, KINDS_BORN_WITH_PLANES, type CreatableKind } from '../../lib/agent-class';
import { BasisLine } from './BasisLine';

import { Loading } from '../shared/Loading';
import { SkeletonRows } from '../../ui';
const ERC20_BALANCE_ABI = [
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'a', type: 'address' }], outputs: [{ type: 'uint256' }] },
] as const;

const lc = (s: string) => s.toLowerCase();

const KIND_LABEL: Record<AgentKind, string> = {
  person: 'Another person of yours',
  'person-treasury': 'Personal treasury',
  org: 'Organization',
  team: 'Team',
  circle: 'Circle',
  church: 'Church',
  household: 'Household',
  'org-treasury': 'Org treasury',
  service: 'Service agent',
  workspace: 'App workspace',
};

/** Cross-component refresh signal: EVERY `useManagedAgents` instance (topbar switcher, org lists,
 *  workspace pages) reloads when this fires — dispatch after any mutation that changes an agent's
 *  identity surface (naming, creating), so dropdowns update without a page refresh. */
export const AGENTS_CHANGED_EVENT = 'ap:agents-changed';
export const notifyAgentsChanged = (): void => {
  // Any writer that announces a change also drops the shared `/connect/related-orgs` payload, so a
  // caller outside connect-client (org lifecycle, enrolment, discussions) can't be served a stale list.
  invalidateRelatedOrgs();
  window.dispatchEvent(new Event(AGENTS_CHANGED_EVENT));
};

/** Shared loader for the member's managed agents — one read path (MAM-D7).
 *
 *  spec 342 — `surface` decides which lifecycle states come back, and the DEFAULT IS THE NARROW
 *  ONE: a screen that never heard of the spec shows only active organizations (and drops the
 *  treasuries hanging off hidden ones). Pass 'roster' for the organizations list, which must show
 *  inactive orgs so they can be reactivated, and 'any' for a page addressed by a specific SA. */
export function useManagedAgents(token: string | null, surface: OrgSurface = 'working') {
  // FIRST PAINT FROM THE LAST READ: the tree this tab already holds shows at once (the switcher, a workspace's
  // identity card), and the read below replaces it. Null after any write that changed the tree.
  const [agents, setAgents] = useState<ManagedAgent[]>(() => peekManagedAgents(token, surface) ?? []);
  const [loaded, setLoaded] = useState(() => peekManagedAgents(token, surface) !== null);
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    const bump = (): void => { invalidateRelatedOrgs(); setReloadKey((k) => k + 1); };
    window.addEventListener(AGENTS_CHANGED_EVENT, bump);
    return () => window.removeEventListener(AGENTS_CHANGED_EVENT, bump);
  }, []);
  useEffect(() => {
    if (!token) { setLoaded(true); return; }
    let cancelled = false;
    void listManagedAgents(token, surface)
      .then((a) => { if (!cancelled) { setAgents(a); setLoaded(true); } })
      .catch(() => { if (!cancelled) setLoaded(true); });
    return () => { cancelled = true; };
  }, [token, reloadKey, surface]);
  // `version` bumps on every reload — treasury balances re-read when it changes (e.g. after funding).
  return { agents, loaded, version: reloadKey, reload: () => setReloadKey((k) => k + 1) };
}

/** Live balance read for a treasury SA, for EVERY coin this Home knows about (`lib/coins.ts`).
 *
 *  It read exactly one — the demo USDC — and printed the answer as "Balance: N USDC", which is not
 *  the balance of the account but the balance of one asset in it. A treasury holding ten thousand
 *  Sheqels of a relying app's currency read "0.00 USDC" here, and its owner reasonably concluded the
 *  money was gone. All the coins are read at once; one that fails costs its own row and no other.
 *
 *  `refreshKey` forces a re-read (the address is stable, so funding wouldn't otherwise refresh it). */
function useCoinBalances(address?: string, refreshKey?: number): { coin: Coin; amount: bigint | null }[] {
  const [bals, setBals] = useState<{ coin: Coin; amount: bigint | null }[]>(() => COINS.map((coin) => ({ coin, amount: null })));
  useEffect(() => {
    if (!address) return;
    let cancelled = false;
    const pub = createPublicClient({ chain: baseSepolia, transport: http('/a2a/rpc') });
    void Promise.all(
      COINS.map(async (coin) => {
        try {
          const b = await pub.readContract({ address: coin.address, abi: ERC20_BALANCE_ABI, functionName: 'balanceOf', args: [address as `0x${string}`] });
          return { coin, amount: b as bigint };
        } catch {
          return { coin, amount: null };
        }
      }),
    ).then((got) => { if (!cancelled) setBals(got); });
    return () => { cancelled = true; };
  }, [address, refreshKey]);
  return bals;
}

export function BalanceLine({ address, refreshKey }: { address: string; refreshKey?: number }) {
  const bals = useCoinBalances(address, refreshKey);
  const rows = shown(bals);
  return (
    <span style={{ fontSize: '.82rem', color: 'var(--c-g500, #64748b)' }}>
      Balance:{' '}
      {rows.map((b, i) => (
        <span key={b.coin.address}>
          {i > 0 ? ' · ' : ''}
          <b>{b.amount !== null ? `${Number(formatUnits(b.amount, b.coin.decimals)).toFixed(2)} ${b.coin.symbol}` : '—'}</b>
        </span>
      ))}
    </span>
  );
}

/** Fund a treasury with demo USDC (gasless mint via the home SA). On success, bumps the parent
 *  reload so the balance re-reads. */
export function FundForm({
  treasury, person, via, token, onDone,
}: {
  treasury: string; person: string; via: string; token: string; onDone: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [amt, setAmt] = useState('10');
  // Which coin to mint. Every coin this Home knows on its chain is a TEST coin with an open mint (the demo
  // USDC, the card room's SHQ), so funding in any of them is the same faucet call with a different asset —
  // a treasury has no currency of its own; it holds whatever was put in it.
  const [coin, setCoin] = useState<Coin>(FUNDING_COIN);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState('');
  const [err, setErr] = useState('');
  // Whether THIS session signs without a device prompt. `null` until known — the note says nothing rather
  // than guessing, because guessing is how it came to promise "no wallet prompt" to a wallet home.
  const [promptless, setPromptless] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    void signsWithoutPrompt(via, token).then((v) => { if (live) setPromptless(v); }).catch(() => { if (live) setPromptless(null); });
    return () => { live = false; };
  }, [via, token]);

  async function go() {
    const n = Number(amt);
    if (!(n > 0)) { setErr('Enter an amount greater than 0.'); return; }
    setBusy(true); setErr(''); setStep('');
    // Through the HARNESS (spec 361 I4): this button and "fund my treasury with N usdc" are one
    // implementation now. Same one signature (the mandate replaces the direct userOp sign), and the
    // converged path fires the spec-360 FundingReceipt the direct mint never left.
    setStep('Granting the funding authority…');
    const sign = await personSignHash(person as `0x${string}`, via, token);
    if (typeof sign !== 'function') { setBusy(false); setErr(sign.error); return; }
    // Whole coins → the atomic figure the rail takes, at the coin's own decimals. Same number the caller
    // used to hand over; the conversion just moved to the one place that knows the decimals.
    const res = await fundThroughHarness({
      treasury: treasury as `0x${string}`,
      amount: BigInt(Math.round(n * 10 ** coin.decimals)),
      ...(coin.primary ? {} : { asset: coin.address }),
      display: `${n} ${coin.symbol.toLowerCase()}`,
      session: { token },
      signHash: sign,
    });
    setBusy(false);
    if (!res.ok) { setErr(res.error); return; }
    setOpen(false);
    onDone();
  }

  if (!open) {
    return (
      <button type="button" className="btn-ghost" style={{ marginTop: '.5rem', fontSize: '.78rem', padding: '.25rem .55rem' }} onClick={() => setOpen(true)}>
        {COINS.length > 1 ? 'Fund' : `Fund with ${FUNDING_COIN.symbol}`}
      </button>
    );
  }
  return (
    <div style={{ marginTop: '.5rem', display: 'flex', flexDirection: 'column', gap: '.4rem' }}>
      <BasisLine needs="test coins minted straight into this treasury — no account is debited (assets live only in treasuries); your credential signs the funding mandate" />
      <div style={{ display: 'flex', gap: '.4rem', alignItems: 'center' }}>
        <input type="number" min="0" step="1" value={amt} onChange={(e) => setAmt(e.target.value)} disabled={busy}
          style={{ width: 90, padding: '.4rem .55rem', fontSize: '.85rem', border: '1px solid var(--c-g200, #e2e8f0)', borderRadius: 6 }} />
        {COINS.length > 1 ? (
          <select value={coin.address} disabled={busy} onChange={(e) => setCoin(COINS.find((c) => c.address === e.target.value) ?? FUNDING_COIN)}
            style={{ padding: '.4rem .55rem', fontSize: '.85rem', border: '1px solid var(--c-g200, #e2e8f0)', borderRadius: 6 }} aria-label="Coin">
            {COINS.map((c) => <option key={c.address} value={c.address}>{c.symbol}</option>)}
          </select>
        ) : (
          <span style={{ fontSize: '.82rem', color: 'var(--c-g500, #64748b)' }}>{FUNDING_COIN.symbol}</span>
        )}
      </div>
      <div style={{ display: 'flex', gap: '.4rem' }}>
        <BusyButton busy={busy} busyLabel={step || 'Funding…'} className="btn-primary" style={{ fontSize: '.8rem', padding: '.35rem .7rem' }} onClick={() => void go()}>
          Fund
        </BusyButton>
        <button type="button" className="btn-ghost" style={{ fontSize: '.8rem', padding: '.35rem .7rem' }} disabled={busy} onClick={() => { setOpen(false); setErr(''); }}>
          Cancel
        </button>
      </div>
      {/* Say what THIS session will actually do. "no wallet prompt" was written for KMS homes and read as
          a promise by everyone: a wallet home signs the mint with its own credential, and a seeded demo
          person signs at the Home. Gas is sponsored either way; the signature is not always free. */}
      <p className="onboarding-note" style={{ margin: 0 }}>
        Mints test {coin.symbol} to this treasury{coin.primary ? ' — the coin the estate\u2019s apps settle in' : ''}. Gas is sponsored.{' '}
        {promptless === null ? '' : promptless ? 'Your home signs it: no wallet prompt.' : 'Your wallet will ask you to sign it.'}
      </p>
      {err && <p className="onboarding-hint taken" style={{ margin: 0 }}>{err}</p>}
    </div>
  );
}

/** THE PLANES A CHARTERED AGENT IS BORN WITH — its vault key at the vault server, its standing inbox-delivery grant,
 *  and its interactions grant with a long session leaf (spec 321 / 322 W2.2). Without them nothing can be written
 *  to the agent AS ITSELF: a publisher service chartered from this page answered 409 "no interactions grant" on its
 *  first release (2026-10-09), because only organizations got these at create. Signed as the agent by its
 *  custodian — zero prompts on the KMS family, device prompts on passkey/wallet. Each leg is idempotent, so this is
 *  also the steward's recovery for an agent that exists without them (the roster's "Enable storage"). */
export async function enableAgentPlanes(agent: string, via: string, token: string, onStep?: (s: string) => void): Promise<{ ok: true } | { ok: false; error: string }> {
  const v = via.toLowerCase() as Via;
  const a = agent as `0x${string}`;
  onStep?.('Enabling storage…');
  const bound = await activateVaultIfNeeded(a, v, { token }, 'caller');
  if (!bound.ok) return { ok: false, error: `vault key: ${bound.error}` };
  const grant = await activateInboxDeliveryIfNeeded(a, v, { token });
  if (!grant.ok) return { ok: false, error: `delivery grant: ${grant.error}` };
  const ix = await activateInteractionsIfNeeded(a, v, { token }, false, ORG_INTERACTIONS_SESSION_LEAF_TTL_SECONDS);
  if (!ix.ok) return { ok: false, error: `interactions grant: ${ix.error}` };
  return { ok: true };
}

/**
 * Charter one managed agent AND everything it is born with — the create ceremony itself, the
 * storage an organization needs before its first member arrives, the playbook the effect resolver
 * reads off the payer, and the member's own timeline entry — in one call that RETURNS THE AGENT.
 *
 * This was the body of `CreateAgentForm.create`, and it is a function now because the form is no
 * longer the only surface that charters an agent. The treasury ceremony (`app/choose-treasury`)
 * creates a person treasury on behalf of an app that asked for one, and it has to hand that
 * treasury's ADDRESS straight back to the app — which a form whose only output is `onDone()`
 * cannot do. Copying the sequence over there would have left four best-effort steps free to drift
 * apart: a treasury born without the playbook that makes it say what it paid, a hole in the
 * timeline, an org with no channel storage. One implementation, two callers, and the result comes
 * back.
 *
 * Everything after the create itself is BEST-EFFORT on purpose. None of it grants anything, and a
 * person's new agent must not fail to exist because a courtesy failed.
 */
export async function createAgentWithBirthrights(
  input: { kind: AgentKind; label?: string; parent: string; person: string; via: string; displayName?: string; /** NAME LATER (2026-10-28): an organization chartered with no public name — neither claimed nor bought; its display name kept in its own `org.profile`, a public name claimed later from its Naming page. */ nameLater?: boolean; /** For a protected label (431 §3): the person's verified email at that domain. */ email?: string; /** A line about it, written with the name (430 N6a). */ about?: string },
  token: string,
  onStep: (s: string) => void,
  completion?: 'household-setup',
): Promise<{ ok: true; result: CreateManagedAgentResult } | { ok: false; error: string }> {
  const { kind, parent, person, via } = input;
  const commonName = (input.displayName ?? '').trim();
  // ap-town spec 431 — on a priced ending the name is BOUGHT, not registered: deploy nameless, then the person's
  // treasury pays for the new agent's name and the agent presents it (`home/charter-name.ts`). The legacy
  // `register(label, owner)` the claim path builds no longer exists on those roots; sending it reverted the
  // whole deploy, so "Add an organization" with a name failed on faithnet from the root switch until this.
  const wantName = !!input.label && input.label.trim().length >= 3;
  const later = (kind === 'org' || kind === 'person-treasury') && input.nameLater === true;
  const bought = wantName && !later && kindNameIsBought(kind);
  const label = bought || later ? undefined : input.label;
  const res = await createManagedAgent(
    { kind, label, parent: parent as `0x${string}`, person: person as `0x${string}`, via, ...(bought || later ? { nameLater: true } : {}) },
    token, onStep,
  );
  if (!res.ok) return res;
  if (bought) {
    const name = await buyNameForNewAgent({ agent: res.result.agent, label: input.label!.trim().toLowerCase(), kind, parent: parent as `0x${string}`, person: person as `0x${string}`, via, token, ...(input.email ? { email: input.email } : {}), ...(commonName ? { displayName: commonName } : {}), ...(input.about?.trim() ? { about: input.about.trim() } : {}) }, onStep);
    if (!name.ok) return { ok: false, error: `${res.result.agent} exists, unnamed — its name was not bought: ${name.error}. Name it from its Naming page.` };
    res.result.name = name.name;
  }
  // spec 321 — enable channel storage AT CREATE so the steward never meets the "Enable (steward)"
  // banner: bind the org's vault key + issue its standing delivery grant (channels.data + message
  // bodies + invite tracking) signed AS THE ORG. Zero prompts on the KMS family (C_sub custodies
  // the org); device prompts on passkey/wallet. Best-effort — the steward-gated Enable button on
  // the channels page remains the recovery path if either leg fails.
  // EVERY RECORD-KEEPING KIND NEEDS THE SAME PLANES (`KINDS_BORN_WITH_PLANES`): a publisher service chartered here
  // had no interactions grant and no vault key and its first release was refused (2026-10-09); a workspace chartered
  // here had no vault and its Library read "auth failed" (Gather27, 2026-10-06) — the Ask-chartered path mints them
  // at genesis, this path did not. Same ceremony, same signer; the org-only seed below stays org-only.
  // Household setup records the new address first, then requires both storage and its app-specific playbook.
  const householdCeremony = kind === 'household' && completion === 'household-setup';
  if (!householdCeremony && KINDS_BORN_WITH_PLANES.has(kind)) {
    try {
      const planes = await enableAgentPlanes(res.result.agent, via, token, onStep);
      if (!planes.ok) throw new Error(planes.error);
    } catch (e) {
      console.warn(`[${kind}-create] storage planes not auto-enabled (the steward's Enable is the recovery):`, e);
    }
  }
  if (kind === 'org') {
    try {
      // spec 321 items 1+3 — seed what members will look at first: the org's profile record (the
      // "About this organization" card + roster read) and a default #general channel, so a fresh
      // org is USABLE without any steward follow-up. Best-effort, like the storage enable above.
      onStep('Setting up the organization…');
      if (res.result.stewardshipDelegation) {
        await vaultWriteWithDelegation(res.result.stewardshipDelegation, 'org.profile', { v: 1, displayName: commonName || res.result.name || label || '' }).catch((e) => console.warn('[org-create] org profile seed failed:', e));
      }
      // The common name onto the steward's link (`lib/org-profile.ts`), after the record it mirrors — the link
      // exists by now (createManagedAgent wrote it), which the projection write requires.
      if (commonName) {
        await fetch('/connect/related-orgs', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ person, orgAgent: res.result.agent.toLowerCase(), orgProfile: { displayName: commonName } }),
        }).catch((e) => console.warn('[org-create] common name not projected:', e));
      }
      // NAME LATER: with no public name, the common name is also its PRIVATE name (`org-localname:<org>`), so the
      // steward's lists show "<name> *" rather than "Unnamed organization". Never a public registration.
      if (later && !res.result.name && commonName) {
        await fetch('/connect/related-orgs', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ person, orgAgent: res.result.agent.toLowerCase(), orgLocalName: { name: commonName } }),
        }).catch((e) => console.warn('[org-create] private name not projected:', e));
      }
      await fetch('/connect/channels', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: 'create', communityId: res.result.agent.toLowerCase(), title: 'general' }),
      }).catch((e) => console.warn('[org-create] default channel failed:', e));
    } catch (e) {
      console.warn('[org-create] channel storage not auto-enabled (use Enable on the channels page):', e);
    }
  }
  // SPEC 428 W3 — A TEAM GRANTS ITS ORGANIZATION A CONTENT READ OF ITSELF, at charter. The team's records stay the team's
  // (its vault); the organization's stewards read them through this `team → org` grant (content, discussion,
  // coordination only — never custody, membership or members' private records). Signed AS THE TEAM by the person who
  // just chartered it (its custodian), projected into `org-teams:<org>` for the org's stewards. Best-effort: a team is
  // never refused for want of it, and `scripts/backfill-428-team-read.mts` is the recovery path.
  if (kind === 'team' && parent.toLowerCase() !== person.toLowerCase()) {
    try {
      const { issueOrgReadDelegation, toWire } = await import('../../lib/delegation');
      const { MCP_SERVER_ID } = await import('../../lib/inbox-delivery');
      const { GOVERNED_CONTENT_SCOPE } = await import('../../lib/workspace-governor');
      const signTeam = await signHashFor(via.toLowerCase() as Via, res.result.agent, { token });
      const grant = toWire(await issueOrgReadDelegation(res.result.agent, parent as `0x${string}`, { server: MCP_SERVER_ID, resources: GOVERNED_CONTENT_SCOPE }, signTeam));
      await fetch('/connect/related-orgs', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ person, orgAgent: parent.toLowerCase(), governedTeam: { team: res.result.agent.toLowerCase(), teamName: res.result.name || label || '', grant } }),
      });
    } catch (e) { console.warn('[team-create] the organization content-read grant was not minted:', e instanceof Error ? e.message : String(e)); }
  }
  // THE PLAYBOOK IT IS BORN WITH (spec 354 §3). A treasury with no assignment runs the bare harness —
  // which is a documented state, except that the spec-360 effect resolver reads the PAYER's playbook,
  // so an unassigned treasury moves money and tells nobody.
  if (!householdCeremony) {
    const born = await assignDefaultArchetype(res.result.agent, kind, token);
    if (!born.ok) console.warn(`[agent-create] no default playbook for ${kind}:`, born.reason);
  }
  // Control-plane timeline (spec 310 W4): a new agent joined the member's tree.
  void emitControlEvent(token, 'agent-added', []);
  notifyAgentsChanged(); // every dropdown/list instance (topbar switcher included) re-reads immediately
  return res;
}

/** Inline "name it and create" form for one agent slot (MAM-D4 exact-name, MAM-D5 one prompt).
 *
 *  `choices` turns the single-slot form into a chartering form: the person picks WHAT to create, and the
 *  suffix beside the name field is the one that kind will actually claim. The list is filtered to the
 *  typed roots this chain has provisioned, so it never offers a kind whose name would fail to claim. */
export function CreateAgentForm({
  kind: fixedKind, choices, parent, person, token, via, onDone, cta, prominent,
}: {
  kind?: AgentKind; choices?: CreatableKind[]; parent: string; person: string; token: string; via: string; onDone: () => void; cta: string;
  /** Render the collapsed trigger as a PRIMARY button (the page's main action), not a quiet ghost link. */
  prominent?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [commonName, setCommonName] = useState('');
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState('');
  const [err, setErr] = useState('');
  const [picked, setPicked] = useState<AgentKind | null>(null);

  const kind: AgentKind = picked ?? fixedKind ?? choices?.[0]?.kind ?? 'org';
  const choice = choices?.find((c) => c.kind === kind);
  // Counterparty-facing agents MUST be named — an organization, a team, a service others will address.
  // Plumbing (a treasury) may defer. The table says which; a single-kind form keeps the old rule.
  const nameRequired = choice ? choice.nameRequired : kind === 'org';

  // An organization may be chartered with NO public name (2026-10-28, Rich): what is typed is then only the name it
  // goes by, kept in its own profile, and the public name is claimed later from its page.
  const canNameLater = kind === 'org';
  async function create(named: boolean, later = false) {
    const clean = label.trim().toLowerCase();
    if (later && label.trim().length < 3) { setErr('Type the name it goes by — at least 3 characters. It stays private until you claim it.'); return; }
    if (named && clean.length < 3) {
      setErr(nameRequired ? 'Organizations require a name — at least 3 characters.' : 'Pick a name with at least 3 characters, or create it unnamed.');
      return;
    }
    setBusy(true); setErr(''); setStep('');
    const res = await createAgentWithBirthrights(
      { kind, label: named ? clean : undefined, parent, person, via, ...(kind === 'org' ? { displayName: commonName.trim() || (later ? label.trim() : '') } : {}), ...(later ? { nameLater: true } : {}) }, token, setStep,
    );
    setBusy(false);
    if (!res.ok) { setErr(res.error); return; }
    setOpen(false); setLabel(''); setCommonName('');
    onDone();
  }

  if (!open) {
    return (
      <button type="button" className={prominent ? 'ui-btn ui-btn--primary' : 'btn-ghost'} style={prominent ? { marginTop: '.5rem' } : { marginTop: '.5rem', fontSize: '.8rem', padding: '.3rem .6rem' }} onClick={() => setOpen(true)}>
        {cta}
      </button>
    );
  }
  return (
    <div style={{ marginTop: '.55rem', display: 'flex', flexDirection: 'column', gap: '.4rem' }}>
      {choices && choices.length > 1 && (
        <label style={{ display: 'flex', gap: '.4rem', alignItems: 'center', fontSize: '.82rem' }}>
          <span style={{ color: 'var(--c-g500, #64748b)' }}>Create</span>
          <select
            value={kind} disabled={busy} onChange={(e) => { setPicked(e.target.value as AgentKind); setErr(''); }}
            data-testid="create-kind"
            style={{ flex: 1, padding: '.35rem .5rem', fontSize: '.85rem', border: '1px solid var(--c-g200, #e2e8f0)', borderRadius: 6 }}
          >
            {choices.map((c) => (
              <option key={c.kind} value={c.kind}>{c.label} · .{tldOfKind(c.kind)}</option>
            ))}
          </select>
        </label>
      )}
      <div style={{ display: 'flex', gap: '.4rem', alignItems: 'center' }}>
        <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={nameRequired ? 'name (required)' : 'name (optional)'} disabled={busy}
          style={{ flex: 1, padding: '.4rem .55rem', fontSize: '.85rem', border: '1px solid var(--c-g200, #e2e8f0)', borderRadius: 6 }} />
        {/* The suffix this agent will ACTUALLY be named under. It was once hardcoded to an untyped
            legacy root while the claim already used the typed one for the kind, so the form promised one
            suffix and produced another. The suffix names the derived TYPE (spec 346), so it is the kind's
            own root (`tldOfKind`), always. */}
        <span style={{ fontSize: '.82rem', color: 'var(--c-g500, #64748b)' }}>.{tldOfKind(kind)}</span>
      </div>
      {/* ap-town spec 431 — a name on a priced ending is bought from YOUR treasury for the new agent. */}
      {kindNameIsBought(kind) && label.trim().length >= 3 && (
        <span style={{ fontSize: '.78rem', color: 'var(--c-g500, #64748b)' }}>
          {(() => { const p = namePrice(label.trim().toLowerCase(), typedTldForKind(kind)!.tld); return p === null ? 'Not a buyable name.' : `${label.trim().toLowerCase()}.${typedTldForKind(kind)!.tld} costs ${p} ${NAMING_COIN?.symbol ?? 'SHQ'}, paid from your treasury.`; })()}
        </span>
      )}
      {/* An organization's NAME is not its handle: the handle above is what it claims, this is what people call
          it and what relying apps show (`org.profile.displayName`). Optional here — the profile card can set it later. */}
      {kind === 'org' && (
        <input value={commonName} onChange={(e) => setCommonName(e.target.value)} placeholder="name people know it by (optional)" disabled={busy}
          aria-label="Common name"
          style={{ padding: '.4rem .55rem', fontSize: '.85rem', border: '1px solid var(--c-g200, #e2e8f0)', borderRadius: 6 }} />
      )}
      <div style={{ display: 'flex', gap: '.4rem', flexWrap: 'wrap' }}>
        <BusyButton busy={busy} busyLabel={step || 'Working…'} className="btn-primary" style={{ fontSize: '.8rem', padding: '.35rem .7rem' }} onClick={() => void create(true)}>
          Create + name
        </BusyButton>
        {canNameLater && (
          <button type="button" className="btn-ghost" style={{ fontSize: '.8rem', padding: '.35rem .7rem' }} disabled={busy} onClick={() => void create(false, true)} data-testid="create-name-later">
            Create, name it later
          </button>
        )}
        {!nameRequired && (
          <button type="button" className="btn-ghost" style={{ fontSize: '.8rem', padding: '.35rem .7rem' }} disabled={busy} onClick={() => void create(false)}>
            Create without a name
          </button>
        )}
        <button type="button" className="btn-ghost" style={{ fontSize: '.8rem', padding: '.35rem .7rem' }} disabled={busy} onClick={() => { setOpen(false); setErr(''); }}>
          Cancel
        </button>
      </div>
      <p className="onboarding-note" style={{ margin: 0 }}>
        Deploys its own Smart Agent, stewarded by you (your key signs for it) — one {via === 'wallet' ? 'wallet' : 'device'} prompt, gas sponsored.
        {' '}{choice?.blurb ? `${choice.blurb} ` : ''}{canNameLater ? 'Create + name claims it publicly now. Name it later keeps the name you type private, in its own profile, until you claim a public name from its page.' : nameRequired ? 'It is counterparty-facing, so a name is required.' : 'A name is optional; you can name it later.'}
      </p>
      {err && <p className="onboarding-hint taken" style={{ margin: 0 }}>{err}</p>}
    </div>
  );
}

/** Claim a name for an already-deployed, NAMELESS managed agent (name-later, one gasless prompt). */
export function NameAgentForm({
  agent, kind, parent, person, token, via, onDone,
}: {
  agent: string; kind: AgentKind; parent: string; person: string; token: string; via: string; onDone: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState('');
  const [err, setErr] = useState('');

  async function go() {
    const clean = label.trim().toLowerCase();
    if (clean.length < 3) { setErr('Pick a name with at least 3 characters.'); return; }
    setBusy(true); setErr(''); setStep('');
    // ap-town spec 431 — on a priced ending the name is bought (the person's treasury pays), never registered.
    const res = kindNameIsBought(kind)
      ? await buyNameForNewAgent({ agent: agent as `0x${string}`, label: clean, kind, parent: parent as `0x${string}`, person: person as `0x${string}`, via, token }, setStep)
      : await nameManagedAgent(
        { agent: agent as `0x${string}`, label: clean, kind, parent: parent as `0x${string}`, person: person as `0x${string}`, via },
        token, setStep,
      );
    setBusy(false);
    if (!res.ok) { setErr(res.error); return; }
    setOpen(false); setLabel('');
    notifyAgentsChanged(); // every dropdown/list instance (topbar switcher included) re-reads immediately
    onDone();
  }

  if (!open) {
    return (
      <button type="button" className="btn-ghost" style={{ marginTop: '.5rem', fontSize: '.78rem', padding: '.25rem .55rem' }} onClick={() => setOpen(true)}>
        Name it
      </button>
    );
  }
  return (
    <div style={{ marginTop: '.5rem', display: 'flex', flexDirection: 'column', gap: '.4rem' }}>
      <div style={{ display: 'flex', gap: '.4rem', alignItems: 'center' }}>
        <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="name" disabled={busy}
          style={{ flex: 1, padding: '.4rem .55rem', fontSize: '.85rem', border: '1px solid var(--c-g200, #e2e8f0)', borderRadius: 6 }} />
        {/* The suffix this agent will ACTUALLY be named under. It was once hardcoded to an untyped
            legacy root while the claim already used the typed one for the kind, so the form promised one
            suffix and produced another. The suffix names the derived TYPE (spec 346), so it is the kind's
            own root (`tldOfKind`), always. */}
        <span style={{ fontSize: '.82rem', color: 'var(--c-g500, #64748b)' }}>.{tldOfKind(kind)}</span>
      </div>
      {/* ap-town spec 431 — a name on a priced ending is bought from YOUR treasury for the new agent. */}
      {kindNameIsBought(kind) && label.trim().length >= 3 && (
        <span style={{ fontSize: '.78rem', color: 'var(--c-g500, #64748b)' }}>
          {(() => { const p = namePrice(label.trim().toLowerCase(), typedTldForKind(kind)!.tld); return p === null ? 'Not a buyable name.' : `${label.trim().toLowerCase()}.${typedTldForKind(kind)!.tld} costs ${p} ${NAMING_COIN?.symbol ?? 'SHQ'}, paid from your treasury.`; })()}
        </span>
      )}
      <div style={{ display: 'flex', gap: '.4rem' }}>
        <BusyButton busy={busy} busyLabel={step || 'Naming…'} className="btn-primary" style={{ fontSize: '.8rem', padding: '.35rem .7rem' }} onClick={() => void go()}>
          Name it
        </BusyButton>
        <button type="button" className="btn-ghost" style={{ fontSize: '.8rem', padding: '.35rem .7rem' }} disabled={busy} onClick={() => { setOpen(false); setErr(''); }}>
          Cancel
        </button>
      </div>
      {err && <p className="onboarding-hint taken" style={{ margin: 0 }}>{err}</p>}
    </div>
  );
}

/** A treasury card — name (or "unnamed" + name-it slot), address, live balance, explorer, fund action, and
 *  (for NAMED treasuries) a "Connect to hosts" popup that runs the bind → authorize → publish ceremony with
 *  the treasury already selected (spec 283/284). */
export function TreasuryCard({
  name, address, sublabel, nameSlot, person, via, token, refreshKey, onFunded,
}: {
  name: string; address: string; sublabel?: string; nameSlot?: React.ReactNode;
  person?: string | null; via?: string; token?: string | null; refreshKey?: number; onFunded?: () => void;
}) {
  const [connectOpen, setConnectOpen] = useState(false);
  return (
    <div className="manage-card">
      <div className="manage-card-head">
        <span className="manage-card-icon"><LandmarkIcon size={17} /></span>
        <span className="manage-card-label">{name || 'Unnamed treasury'}</span>
        <span className="manage-card-badge live">{sublabel ?? KIND_LABEL['person-treasury']}</span>
      </div>
      <div style={{ margin: '.45rem 0' }}><AddressChip address={address as `0x${string}`} size="sm" /></div>
      <p className="manage-card-blurb" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '.5rem' }}>
        <BalanceLine address={address} refreshKey={refreshKey} />
        <ExplorerLink address={address} label="explorer ↗" />
      </p>
      {!name && nameSlot}
      <div style={{ display: 'flex', gap: '.4rem', flexWrap: 'wrap' }}>
        {token && person && onFunded && <FundForm treasury={address} person={person} via={via ?? ''} token={token} onDone={onFunded} />}
        {name && token && (
          <button type="button" className="btn-ghost" style={{ marginTop: '.5rem', fontSize: '.78rem', padding: '.25rem .55rem' }} onClick={() => setConnectOpen(true)}>
            Connect to hosts
          </button>
        )}
      </div>
      {/* The relationship picture — shows only once the treasury has bound its A2A + MCP hosts on-chain. */}
      {name && <ConnectedHosts name={name} address={address} />}
      {connectOpen && token && (
        <ConnectTreasuryModal treasury={address} name={name} person={person} via={via} token={token}
          onClose={() => setConnectOpen(false)} onDone={onFunded} />
      )}
    </div>
  );
}

// ── /you — your personal treasury ───────────────────────────────────────
/** spec 342 — the one place an inactive org is shown, so it is the one place it can be brought
 *  back. Writes the org's own `org.lifecycle` record over the stewardship delegation the tree row
 *  already carries; without that delegation there is nothing to present, so the row says so
 *  instead of offering a button that would 403. */
function ActivateOrgRow({ org, person, token, onDone }: {
  org: ManagedAgent; person: string; token: string; onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const stewardship = org.stewardshipDelegation as DelegationWire | undefined;

  return (
    <div style={{ marginTop: '.5rem', padding: '.55rem .65rem', borderRadius: 8, background: 'var(--color-amber-50, #fffbeb)' }}>
      <p className="manage-card-blurb" style={{ margin: '0 0 .45rem', fontSize: '.78rem' }}>
        Deactivated — hidden everywhere else in your home.
      </p>
      {stewardship ? (
        <BusyButton
          busy={busy}
          busyLabel="Activating…"
          className="btn-ghost"
          style={{ fontSize: '.78rem', padding: '.25rem .55rem' }}
          onClick={() => {
            setBusy(true);
            setErr(null);
            void setOrgLifecycleStatus({
              person: person as `0x${string}`,
              org: org.agent,
              token,
              stewardship,
              status: 'active',
            }).then((r) => {
              setBusy(false);
              if (!r.ok) { setErr(r.error); return; }
              notifyAgentsChanged();
              onDone();
            });
          }}
        >
          Activate
        </BusyButton>
      ) : (
        <p className="manage-card-blurb" style={{ margin: 0, fontSize: '.75rem' }}>
          You hold no stewardship delegation on this organization, so only a steward can activate it.
        </p>
      )}
      {err && <p className="manage-card-blurb" style={{ margin: '.35rem 0 0', fontSize: '.75rem', color: 'var(--c-danger, #dc2626)' }}>{err}</p>}
    </div>
  );
}

// ── /organizations — orgs + each org's treasury + create ────────────────
export function OrganizationsManager({
  token, person, via, onSelect, initialFilter = 'all',
}: { token: string | null; person: string | null; via: string; onSelect?: (orgAgent: string) => void; initialFilter?: 'all' | 'org' | 'service' | 'person' }) {
  // 'roster' (spec 342): this list shows deactivated orgs — it is the route back to activating them.
  const { agents, loaded, version, reload } = useManagedAgents(token, 'roster');
  const [filter, setFilter] = useState<'all' | 'org' | 'service' | 'person'>(initialFilter);
  if (!token || !person) return null;
  // ADR-0046 — the CLASS is the trichotomy (a team is an organization, a treasury is a service); the row
  // says which SUBCLASS it is. The filter groups by class because that is the distinction the substrate
  // makes; it never invents a third category to hold the things that did not fit.
  const orgs = agents.filter((a) => agentClassOf(a.kind) === 'org');
  // A treasury is shown INSIDE the organization it belongs to, so it would read twice here.
  const services = agents.filter((a) => agentClassOf(a.kind) === 'service' && a.kind !== 'org-treasury');
  // OTHER PEOPLE OF YOURS — person-class agents this custodian holds besides the one they are signed in as
  // (a trail name, a pen name, a character in a game). They fell through both filters above and so appeared
  // on no page at all: chartered, custodied, named on chain, and invisible to the person who owns them.
  const others = agents.filter((a) => agentClassOf(a.kind) === 'person');
  const treasuryFor = (org: string) => agents.find((a) => a.kind === 'org-treasury' && lc(a.parent) === lc(org));
  const claimable = (k: AgentKind) => !!typedTldForKind(k);
  // The connected person's own name, for the row that is them. A home with no name yet still has a person.
  const selfRegistered = useRegisteredName((person ?? null) as `0x${string}` | null);
  const selfName = selfRegistered.name ?? '';
  const showPeople = filter === 'all' || filter === 'person';
  const showOrgs = filter === 'all' || filter === 'org';
  const showServices = filter === 'all' || filter === 'service';
  // The filter NARROWS a page that already shows its own structure — it is not the structure. With
  // everything shown, the two classes read as headed sections; picking one hides the other rather than
  // rearranging the page under you.
  const Filter = () => (
    <div className="ui-toolbar">
      <div className="ui-tabs" role="tablist" aria-label="Filter what you steward">
        {([['all', 'All', 1 + others.length + orgs.length + services.length], ['person', 'People', 1 + others.length], ['org', 'Organizations', orgs.length], ['service', 'Services', services.length]] as const).map(([v, l, n]) => (
          <button key={v} type="button" role="tab" aria-selected={filter === v} onClick={() => setFilter(v)} data-testid={`steward-filter-${v}`} className="ui-tab">{l}<span className="ui-count">{n}</span></button>
        ))}
      </div>
    </div>
  );
  const Heading = ({ children, n }: { children: React.ReactNode; n?: number }) => (
    <div className="ui-section-head" style={{ gridColumn: '1 / -1', marginTop: 'var(--sp-3)' }}><h2>{children}{typeof n === 'number' && <span className="ui-count">{n}</span>}</h2></div>
  );

  return (
    <div className="dash-section">
      {/* STRUCTURE FIRST (owner, 2026-10-02): the filter and the prominent "Add an organization" card render
          immediately — neither needs the agent tree — and the rows skeleton while that read is out. */}
      <Filter />
        <div className="manage-grid">
          {/* ADD AN ORGANIZATION — the page's own primary action (owner, 2026-10-02: moved off the header and
              made prominent here, on the Stewardship organizations page). Full-width, amber-accented, at the top
              of the list, with the same gasless in-home charter ceremony. Shown while organizations are in view
              and the `.org` typed root is provisioned on this chain. */}
          {showOrgs && person && claimable('org') && (
            <div className="manage-card" style={{ gridColumn: '1 / -1', borderColor: 'var(--color-amber-500)' }} data-testid="add-organization">
              <div className="manage-card-head">
                <span className="manage-card-icon"><BuildingIcon size={17} /></span>
                <span className="manage-card-label">Add an organization</span>
                <span className="manage-card-badge live">new</span>
              </div>
              <p className="manage-card-blurb">An organization you steward — its own Smart Agent and typed <code>.org</code> name, custodied by you and created gaslessly in your home.</p>
              <CreateAgentForm kind="org" parent={person} person={person} token={token} via={via} onDone={reload} cta="Add an organization" prominent />
            </div>
          )}
          {!loaded ? (
            <div style={{ gridColumn: '1 / -1' }}><SkeletonRows rows={5} lead /></div>
          ) : (
          <>
          {/*
            * YOUR OWN PEOPLE LEAD, AND YOU ARE THE FIRST OF THEM.
            *
            * The first cut listed only the OTHERS, so a custodian who had chartered none saw "People 0" on a
            * page that was showing them their own home — true of the list and false of the person reading
            * it, who plainly has at least one. You are a person of yours; you are simply the DEFAULT one,
            * which is a fact worth stating rather than a row worth hiding. It is also where the choice
            * between them belongs once there is more than one to choose.
            */}
          {showPeople && <Heading n={1 + others.length}>People</Heading>}
          {showPeople && (
            <div className="manage-card" key="self">
              <div className="manage-card-head">
                <span className="manage-card-icon"><UserIcon size={17} /></span>
                <span className="manage-card-label">{selfName || 'You'}</span>
                <span className="manage-card-badge live">default</span>
              </div>
              <p className="manage-card-blurb">
                The person your home opens as. Everything that needs to reach YOU addresses this one.
              </p>
            </div>
          )}
          {showPeople && others.map((who) => (
            <div className="manage-card" key={who.agent}>
              <div className="manage-card-head">
                <span className="manage-card-icon"><UserIcon size={17} /></span>
                <span className="manage-card-label">{who.name || 'Unnamed person'}</span>
                <span className="manage-card-badge">person</span>
              </div>
              <div style={{ margin: '.45rem 0' }}><AddressChip address={who.agent as `0x${string}`} size="sm" /></div>
              {/* A WAY IN, like every organization row has. These cards listed the names and did nothing with
                  them, so the one page that admits you have other names was also the one place you could not
                  go to one. */}
              <p className="manage-card-blurb">
                Another name of yours, with a vault of its own — and never the one your home opens as.{' '}
                <a href={`/as/${who.agent}`}>Act as this name →</a>
              </p>
            </div>
          ))}
          {showOrgs && orgs.length > 0 && <Heading n={orgs.length}>Organizations</Heading>}
          {showOrgs && orgs.map((org) => {
            const t = treasuryFor(org.agent);
            const status = orgStatusOf(org);
            const inactive = status === 'inactive';
            const steward = org.relationship === 'steward' && !!org.stewardshipDelegation;
            return (
              <div className="manage-card" key={org.agent} style={inactive ? { opacity: 0.72 } : undefined}>
                <div className="manage-card-head">
                  <span className="manage-card-icon"><BuildingIcon size={17} /></span>
                  {/* A private name (no public one yet) is marked `*`, as everywhere else a local name shows. */}
                  <span className="manage-card-label" title={org.nameIsLocal ? 'A private name — it has no public name yet' : undefined}>{org.name ? `${org.name}${org.nameIsLocal ? ' *' : ''}` : 'Unnamed organization'}</span>
                  <span className={`manage-card-badge${inactive ? '' : ' live'}`}>
                    {/* The subclass word (team / circle / church), not the class — a church is an organization, and says which. */}
                    {inactive ? STATUS_LABEL.inactive : orgKindWordOf(org.kind).replace(/^./, (c) => c.toUpperCase())}
                  </span>
                </div>
                <div style={{ margin: '.45rem 0' }}><AddressChip address={org.agent as `0x${string}`} size="sm" /></div>
                <p className="manage-card-blurb">
                  {steward ? 'You steward this organization. ' : org.relationship === 'member' ? 'You are a member. ' : ''}<ExplorerLink address={org.agent} label="explorer ↗" />
                  {onSelect && <> · <button type="button" onClick={() => onSelect(org.agent)} style={{ background: 'none', border: 'none', color: 'var(--color-amber-700)', cursor: 'pointer', padding: 0, minHeight: 0, fontSize: 'inherit' }}>view data →</button></>}
                </p>
                {/* Discussions can work while delivery to the organization's vault is still disabled. */}
                {steward && status === 'active' &&
                  <ServicePlanes agent={org.agent} token={token} via={via} subject="organization" />}
                {(!org.name || org.nameIsLocal) && <NameAgentForm agent={org.agent} kind="org" parent={person} person={person} token={token} via={via} onDone={reload} />}
                {inactive && <ActivateOrgRow org={org} person={person} token={token} onDone={reload} />}
                <div style={{ marginTop: '.6rem', paddingTop: '.55rem', borderTop: '1px solid var(--c-g100, #eee)' }}>
                  {t ? (
                    <div style={{ fontSize: '.82rem', display: 'flex', flexDirection: 'column', gap: '.25rem' }}>
                      <span style={{ color: 'var(--c-g500, #64748b)' }}><LandmarkIcon size={13} /> Treasury: <b>{t.name || 'Unnamed'}</b></span>
                      <AddressChip address={t.agent as `0x${string}`} size="sm" />
                      <BalanceLine address={t.agent} refreshKey={version} />
                      {!t.name && <NameAgentForm agent={t.agent} kind="org-treasury" parent={org.agent} person={person} token={token} via={via} onDone={reload} />}
                      <FundForm treasury={t.agent} person={person} via={via} token={token} onDone={reload} />
                    </div>
                  ) : (
                    <CreateAgentForm kind="org-treasury" parent={org.agent} person={person} token={token} via={via} onDone={reload} cta="Create org treasury" />
                  )}
                </div>
                {/* Charter INSIDE this organization — a team, a workspace, a service. The parent is the org,
                    so the child's stewardship grant points at it and its typed name lands under the org's
                    authority. Chartering was only possible from the person's own realm before, which made a
                    team under an organization something you could ask for but not click. */}
                <div style={{ marginTop: '.5rem', paddingTop: '.5rem', borderTop: '1px solid var(--c-g100, #eee)' }}>
                  <CreateAgentForm
                    choices={creatableKinds('org', claimable).filter((c) => c.kind !== 'org-treasury')}
                    parent={org.agent} person={person} token={token} via={via} onDone={reload} cta="Charter inside this organization"
                  />
                </div>
              </div>
            );
          })}

          {/* Every service-class agent you steward — a workspace, a registry, a plain `.svc` service. They
              were invisible here: this page listed org-class agents only, so a service you had chartered
              existed, resolved, and appeared nowhere you could act on it. */}
          {showServices && services.length > 0 && <Heading n={services.length}>Services</Heading>}
          {showServices && services.map((svc) => (
            <div className="manage-card" key={svc.agent}>
              <div className="manage-card-head">
                <span className="manage-card-icon"><LandmarkIcon size={17} /></span>
                <span className="manage-card-label">{svc.name || 'Unnamed service agent'}</span>
                <span className="manage-card-badge live">{KIND_LABEL[svc.kind]}</span>
              </div>
              <div style={{ margin: '.45rem 0' }}><AddressChip address={svc.agent as `0x${string}`} size="sm" /></div>
              <p className="manage-card-blurb">You steward it — your key signs for it. <ExplorerLink address={svc.agent} label="explorer ↗" /></p>
              {/* M06 (398 §4.4) — the fleet boundary on the services roster too: runs at · may spend · holds — and the
                  steward's Enable when a plane is missing (a service chartered before 2026-10-10 was born without them). */}
              <ServicePlanes agent={svc.agent} token={token} via={via} />
              {!svc.name && <NameAgentForm agent={svc.agent} kind={svc.kind} parent={svc.parent} person={person} token={token} via={via} onDone={reload} />}
              {svc.kind === 'workspace' && <WorkspaceGovernanceRow ws={svc} orgs={orgs} person={person} token={token} via={via} />}
            </div>
          ))}

          {/* Charter something new — the kind picker offers every typed root THIS chain has provisioned. */}
          <Heading>Charter a new agent</Heading>
          <div className="manage-card">
            <div className="manage-card-head">
              <span className="manage-card-icon"><BuildingIcon size={17} /></span>
              <span className="manage-card-label">New agent</span>
              <span className="manage-card-badge">new</span>
            </div>
            <p className="manage-card-blurb">An organization, team, workspace or service you control — its own Smart Agent and typed name.</p>
            <CreateAgentForm choices={creatableKinds('person', claimable)} parent={person} person={person} token={token} via={via} onDone={reload} cta="Create agent" />
          </div>
          </>
          )}
        </div>
    </div>
  );
}

/** Offer storage repair to the steward and confirm the result by re-reading the agent's grants. */
function ServicePlanes({ agent, token, via, subject = 'service' }: {
  agent: string; token: string; via: string; subject?: 'organization' | 'service';
}) {
  const [needed, setNeeded] = useState<'delivery' | 'storage' | 'unconfigured' | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function enable(): Promise<void> {
    if (!needed || needed === 'unconfigured' || busy) return;
    setBusy(true); setError(null);
    try {
      // The full ceremony also starts delivery in the background when it binds the vault.
      // A current, bound organization missing only delivery should sign just that grant.
      const r = needed === 'delivery'
        ? await activateInboxDeliveryIfNeeded(agent as `0x${string}`, via.toLowerCase() as Via, { token })
        : await enableAgentPlanes(agent, via, token);
      if (!r.ok) { setError(r.error); setBusy(false); return; }
      setRefresh((n) => n + 1);
    } catch {
      setError('Storage could not be enabled. Check your connection and try again.');
      setBusy(false);
    }
  }
  return (
    <>
      <FleetLines agent={agent as `0x${string}`} token={token} stewardship refresh={refresh}
        onFacts={(f) => {
          // Provisioning can skip delivery when the estate hasn't configured it. Only the readback confirms repair.
          const unconfigured = f.planes.delivery !== true && !DELIVERY_SERVICE_SA;
          setBusy(false);
          const deliveryOnly = subject === 'organization' && f.planes.delivery === false && f.vault.bound === true
            && f.planes.interactions === true && f.planes.current === true && f.planes.missing?.length === 0;
          setNeeded(f.complete ? null : unconfigured ? 'unconfigured' : deliveryOnly ? 'delivery' : 'storage');
          if (refresh && !f.complete && !unconfigured) setError('Storage is still incomplete. Check the grants before trying again.');
        }} />
      {needed === 'unconfigured' ? (
        <p role="alert" className="manage-card-blurb">
          Home’s delivery service is not configured. Ask the estate operator to configure delivery before enabling storage for this {subject}.
        </p>
      ) : needed && (
        <div style={{ marginTop: '.45rem', display: 'flex', gap: '.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
          <BusyButton busy={busy} busyLabel="Signing…" className="btn sm" onClick={() => void enable()}>Enable storage (steward)</BusyButton>
          <span style={{ fontSize: '.72rem', opacity: 0.8 }}>
            {needed === 'delivery'
              ? 'This organization cannot store invitations yet. As steward, you authorize its delivery grant.'
              : <>As steward, you authorize the {subject}’s vault key, delivery and interactions grants.</>}
          </span>
        </div>
      )}
      {error && <p role="alert" style={{ margin: '.3rem 0 0', fontSize: '.75rem', color: 'var(--color-danger, #b91c1c)' }}>{error}</p>}
    </>
  );
}

// ── /treasuries — every treasury, personal + org ────────────────────────
export function TreasuriesRollup({ token, person, via }: { token: string | null; person: string | null; via: string }) {
  const { agents, loaded, version, reload } = useManagedAgents(token);
  if (!token || !person) return null;
  // ALL of them. A person may hold several — the Ask can charter one in a sentence, and creating
  // alice3.treasury while alice2.treasury existed made the new one vanish from the page that is supposed
  // to list it. Org treasuries were always a list here; personal ones were a single `find`.
  const personal = agents.filter((a) => a.kind === 'person-treasury');
  const orgTreasuries = agents.filter((a) => a.kind === 'org-treasury');
  const orgName = (orgAgent: string) => agents.find((a) => agentClassOf(a.kind) === 'org' && lc(a.agent) === lc(orgAgent))?.name ?? 'organization';

  return (
    <div className="dash-section">
      {!loaded ? (
        // STRUCTURE FIRST (owner, 2026-10-02): the section heading + skeleton cards while the agent tree is out.
        <>
          <div className="ui-section-head"><h2>Treasuries</h2></div>
          <div className="manage-grid"><div style={{ gridColumn: '1 / -1' }}><SkeletonRows rows={2} lead /></div></div>
        </>
      ) : (
        <>
          <div className="ui-section-head"><h2>Personal<span className="ui-count">{personal.length}</span></h2></div>
          <div className="manage-grid">
            {personal.length ? (
              personal.map((t) => (
                <TreasuryCard key={t.agent} name={t.name} address={t.agent}
                  person={person} via={via} token={token} refreshKey={version} onFunded={reload}
                  nameSlot={
                    <>
                      <NameAgentForm agent={t.agent} kind="person-treasury" parent={person} person={person} token={token} via={via} onDone={reload} />
                      {/* WHICH ONE RECEIVES. Holding several is ordinary; only you know which is the one
                          to be paid into, and saying so spares every payer a question about your accounts. */}
                      <PrimaryPayee
                        treasury={t.agent} person={person} token={token}
                        signHash={async (d) => (await signHashFor(via as Via, person as `0x${string}`, { token }))(d)}
                      />
                    </>
                  } />
              ))
            ) : null}
            {/* ALWAYS offered, not only when there are none. Holding one treasury is not a reason to be
                unable to make another: a second is how you separate what is yours from what you are
                holding for something, and an UNNAMED one is how you keep a payment address off the
                public record entirely (spec 338). The card used to appear only in the empty state, so a
                person with one treasury had no way to make a second from the page that lists them. */}
            <div className="manage-card">
              <div className="manage-card-head">
                <span className="manage-card-icon"><LandmarkIcon size={17} /></span>
                <span className="manage-card-label">{personal.length ? 'Another personal treasury' : 'Personal treasury'}</span>
                <span className="manage-card-badge">{personal.length ? 'Optional' : 'Not yet'}</span>
              </div>
              <p className="manage-card-blurb">
                Your own money agent — holds funds and pays on your behalf.
                {' '}An unnamed one is not in the public directory: someone can only pay it if you give them a way to find it.
              </p>
              <CreateAgentForm kind="person-treasury" parent={person} person={person} token={token} via={via} onDone={reload} cta={personal.length ? 'Create another treasury' : 'Create personal treasury'} />
            </div>
          </div>

          <div className="ui-section-head" style={{ marginTop: 'var(--sp-6)' }}><h2>Organization treasuries</h2></div>
          {orgTreasuries.length === 0 ? (
            <p className="manage-card-blurb">No org treasuries yet — create one from an organization in <a href="/agents">Agents</a>.</p>
          ) : (
            <div className="manage-grid">
              {orgTreasuries.map((t) => (
                <TreasuryCard key={t.agent} name={t.name} address={t.agent} sublabel={`${orgName(t.parent)} treasury`}
                  person={person} via={via} token={token} refreshKey={version} onFunded={reload}
                  nameSlot={<NameAgentForm agent={t.agent} kind="org-treasury" parent={t.parent} person={person} token={token} via={via} onDone={reload} />} />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * A GOVERNED WORKSPACE'S GRANTS (Rich, 2026-10-28): says which of the two governance grants this workspace lacks — the
 * workspace → organization content read, the organization → workspace operating grant — and offers Repair, which issues
 * only the missing ones. Silent when both are there, and for a standalone workspace (no governor recorded).
 */
function WorkspaceGovernanceRow({ ws, orgs, person, token, via }: { ws: ManagedAgent; orgs: ManagedAgent[]; person: string; token: string; via: string }) {
  const [gaps, setGaps] = useState<GovernanceGrant[] | null>(null);
  const [governor, setGovernor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const wire = ws.stewardshipDelegation as DelegationWire | undefined;
  useEffect(() => {
    if (!wire) return;
    let live = true;
    void vaultReadWithDelegation(wire, WORKSPACE_GOVERNOR_RECORD)
      .then((pointer) => {
        if (!live) return;
        const g = governorOf(pointer);
        setGovernor(g);
        setGaps(g ? governanceGaps(pointer, ws.agent) : []);
      })
      .catch(() => { if (live) setGaps([]); });
    return () => { live = false; };
  }, [wire, ws.agent]);
  if (!gaps || !gaps.length || !governor || !wire) return msg ? <p className="onboarding-note" style={{ margin: '.4rem 0 0' }}>{msg}</p> : null;
  const org = orgs.find((o) => o.agent.toLowerCase() === governor);
  const orgWire = org?.stewardshipDelegation as DelegationWire | undefined;
  async function repair() {
    if (!orgWire) return;
    setBusy(true); setMsg('');
    const r = await repairWorkspaceGovernance({
      ws: ws.agent as `0x${string}`, wsStewardship: wire!, governor: governor as `0x${string}`, orgStewardship: orgWire,
      label: ws.name || '', person: person as `0x${string}`, via: via.toLowerCase() as Via, auth: { token }, token,
    });
    setBusy(false);
    if (!r.ok) { setMsg(r.error); return; }
    setGaps(r.missing);
    setMsg(r.missing.length ? `Partly repaired — still missing: ${r.missing.map(governanceGapWords).join('; ')}.` : 'Repaired — both governance grants are in place.');
  }
  return (
    <div style={{ marginTop: '.5rem', paddingTop: '.5rem', borderTop: '1px solid var(--c-g100, #eee)', fontSize: '.82rem' }} data-testid={`ws-governance-${ws.agent.toLowerCase()}`}>
      <p className="onboarding-hint taken" style={{ margin: 0 }}>
        Governed by {org?.name || governor}, but missing {gaps.map(governanceGapWords).join(' and ')}.
      </p>
      {orgWire ? (
        <BusyButton busy={busy} busyLabel="Repairing…" className="btn-ghost" style={{ fontSize: '.8rem', padding: '.3rem .6rem', marginTop: '.35rem' }} onClick={() => void repair()}>
          Repair governance
        </BusyButton>
      ) : (
        <p className="onboarding-note" style={{ margin: '.3rem 0 0' }}>A steward of {org?.name || 'the governing organization'} can repair it.</p>
      )}
      {msg && <p className="onboarding-note" style={{ margin: '.3rem 0 0' }}>{msg}</p>}
    </div>
  );
}
