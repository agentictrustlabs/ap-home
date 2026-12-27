'use client';
// Names under <my name> (spec 459 §4.7): issue `label.<name>` to an agent you choose — one of yours (a person, a
// nameless agent) or any agent by address — and see the names already under it. The owner agent registers it
// directly with the name registry; there is no fee and no gate. Shown only when the signed-in agent owns the name on
// chain right now.
import { useCallback, useEffect, useState } from 'react';
import { createPublicClient, http, type Address } from 'viem';
import { BusyButton } from '../../shared/BusyButton';
import { btnPrimarySty, cardSty, errorText, inputSty, mono, mutedText, shortAddr } from '../theme';
import { signHashFor, type Via } from '../../../home/onboarding';
import { executeCalls, listManagedAgents, type ManagedAgent } from '../../../connect-client';
import { CHAIN, CONTRACTS, DEFAULT_RPC_URL } from '../../../lib/chain';
import { buildIssueSubnameCall, childName, listSubnames, nodeOf, ownerOfName, subnameLabelProblem, type RegistryReader, type Subname } from '../../../lib/subnames';
import { agentNameRegistryAbi } from '@agenticprimitives/agent-naming';

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const reader = (): RegistryReader => createPublicClient({ chain: CHAIN, transport: http(DEFAULT_RPC_URL) }) as unknown as RegistryReader;

export function SubnamesCard({ name, agent, via, token }: { name: string; agent: Address; via: Via; token: string | null }) {
  const registry = CONTRACTS.agentNameRegistry as Address;
  const [owns, setOwns] = useState<boolean | null>(null);
  const [children, setChildren] = useState<Subname[] | null>(null);
  const [mine, setMine] = useState<ManagedAgent[]>([]);
  const [label, setLabel] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [issued, setIssued] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const owner = await ownerOfName(reader(), registry, name);
      const yes = owner.toLowerCase() === agent.toLowerCase();
      setOwns(yes);
      if (yes) setChildren(await listSubnames(reader(), registry, name));
    } catch { setOwns(null); }
  }, [registry, name, agent]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (token) void listManagedAgents(token, 'any').then(setMine).catch(() => setMine([])); }, [token]);

  if (!owns || !token) return null;
  const problem = label ? subnameLabelProblem(label) : null;
  const target = to.trim();
  const taken = !!children?.some((c) => c.label === label.trim().toLowerCase());

  const issue = async () => {
    const p = subnameLabelProblem(label);
    if (p) { setErr(p); return; }
    if (!ADDRESS_RE.test(target)) { setErr('Choose who it is for: one of your agents, or an agent’s address.'); return; }
    setBusy(true); setErr(''); setIssued(null);
    try {
      const resolver = (await reader().readContract({ address: registry, abi: agentNameRegistryAbi, functionName: 'resolver', args: [nodeOf(name)] })) as Address;
      const sign = await signHashFor(via, agent, { token });
      const r = await executeCalls(agent, sign, [buildIssueSubnameCall({ registry, parent: name, label, newOwner: target as Address, resolver })]);
      if (!r.ok) { setErr(r.error); return; }
      setIssued(childName(label, name)); setLabel(''); setTo('');
      await load();
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  return (
    <div style={{ ...cardSty, marginBottom: '1.1rem' }}>
      <h3 style={{ marginTop: 0, marginBottom: '.3rem' }}>Names under {name}</h3>
      <p style={{ fontSize: '.85rem', color: 'var(--color-text-body)', margin: '0 0 .7rem' }}>
        You own <strong>{name}</strong>, so names under it are yours to give: <code>{`family.${name}`}</code>, <code>{`work.${name}`}</code>. Each goes to the agent you choose, and it owns it from then on. No fee. A name is an address card: it gives nobody authority.
      </p>
      {children === null ? <p style={mutedText}>Reading the names under {name}…</p> : children.length === 0 ? (
        <p style={{ ...mutedText, fontSize: '.84rem' }}>No names under {name} yet.</p>
      ) : (
        <ul style={{ margin: '0 0 .7rem', paddingLeft: '1.1rem', fontSize: '.86rem' }}>
          {children.map((c) => <li key={c.node}><strong>{c.name}</strong> <span style={{ ...mono, ...mutedText, fontSize: '.76rem' }}>→ {c.owner.toLowerCase() === agent.toLowerCase() ? 'you' : shortAddr(c.owner)}</span></li>)}
        </ul>
      )}
      <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
        <input value={label} onChange={(e) => { setLabel(e.target.value); setErr(''); }} placeholder="label" autoCapitalize="none" spellCheck={false} aria-label={`New name under ${name}`} disabled={busy} style={{ ...inputSty, width: 140 }} />
        <span style={{ ...mutedText, fontSize: '.82rem' }}>.{name}</span>
        <select value={mine.some((m) => m.agent.toLowerCase() === target.toLowerCase()) ? target : ''} onChange={(e) => setTo(e.target.value)} aria-label="Who it is for" disabled={busy} style={{ ...inputSty, minWidth: 180 }}>
          <option value="">for…</option>
          <option value={agent}>you ({shortAddr(agent)})</option>
          {mine.filter((m) => m.agent.toLowerCase() !== agent.toLowerCase()).map((m) => (
            <option key={m.agent} value={m.agent}>{m.name || `nameless ${m.kind}`} ({shortAddr(m.agent)})</option>
          ))}
        </select>
        <input value={to} onChange={(e) => setTo(e.target.value)} placeholder="or an agent address 0x…" spellCheck={false} aria-label="Agent address" disabled={busy} style={{ ...inputSty, flex: 1, minWidth: 200 }} />
        <BusyButton busy={busy} busyLabel="Issuing…" style={btnPrimarySty} onClick={() => void issue()} disabled={busy || !!problem || !label || taken || !ADDRESS_RE.test(target)}>Issue</BusyButton>
      </div>
      {label && (problem || taken) && <p style={{ ...errorText, fontSize: '.8rem', margin: '.4rem 0 0' }}>{problem ?? `${childName(label, name)} is already issued.`}</p>}
      {issued && <p style={{ fontSize: '.84rem', margin: '.5rem 0 0' }}>✓ {issued} is issued.</p>}
      {err && <p style={{ ...errorText, fontSize: '.82rem', margin: '.4rem 0 0' }}>{err}</p>}
    </div>
  );
}
