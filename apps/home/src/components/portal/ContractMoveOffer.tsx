'use client';
// AFTER A CONTRACT MOVE, FOR SOMEONE WHO SIGNS WITH A PASSKEY OR A WALLET. The permission by which an organization lets
// them act for it names the replaced contracts, so it stopped working. A key-service home renews it on its own; a device is
// never asked on a page load, so this says which agents wait and the person starts it. Not now keeps it for the next visit.
import { useEffect, useState } from 'react';
import { createPublicClient, http, type Address } from 'viem';
import { useSession } from '../../context/session';
import { listManagedAgents, type ManagedAgent } from '../../connect-client';
import { sessionCustodiesAccount } from '../../home/grant-scope-offer';
import { moveStewardedAgents, resolveVia } from '../../home/onboarding';
import { CHAIN, CHAIN_ID, DEFAULT_RPC_URL, MOVED_CONTRACTS, PREVIOUS_PERMISSIONS } from '../../lib/chain';
import { isDemoCustodyHome } from '../../lib/persona-custody';
import { awaitingRenewal, stillGiven, type PermissionReader } from '../../lib/renewed-permission';
import { Button, Drawer, ErrorNote, Note } from '../../ui';

export function ContractMoveOffer() {
  const { session, profile, agentAddress } = useSession();
  const token = session?.token ?? '';
  const via = resolveVia((profile as { credential?: string } | null)?.credential, session?.via);
  const person = agentAddress as Address | null;
  const [waiting, setWaiting] = useState<ManagedAgent[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const previous = PREVIOUS_PERMISSIONS;
    if (!previous || !token || !person || (via !== 'passkey' && via !== 'wallet')) return;
    let gone = false;
    void (async () => {
      if (await isDemoCustodyHome(token).catch(() => false)) return;
      const reader = createPublicClient({ chain: CHAIN, transport: http(DEFAULT_RPC_URL) }) as unknown as PermissionReader;
      const rows = await awaitingRenewal(await listManagedAgents(token, 'any'), person, {
        moved: MOVED_CONTRACTS,
        stillGiven: (wire) => stillGiven(wire, { reader, chainId: CHAIN_ID, previousManager: previous.manager, previousTimestamp: previous.timestamp }),
        custodies: (account) => sessionCustodiesAccount(account, token),
      });
      if (!gone) setWaiting(rows);
    })().catch((e) => console.warn('[contracts] could not check which permissions need renewing:', e instanceof Error ? e.message : String(e)));
    return () => { gone = true; };
  }, [token, person, via]);

  if (!waiting.length || !person) return null;
  const name = (a: ManagedAgent) => a.name || a.agent;
  const renew = async () => {
    setBusy(true); setError(null);
    const r = await moveStewardedAgents({ token, via, promptless: true, person, list: async () => waiting }).catch((e) => ({ failed: waiting.map((w) => ({ agent: w.agent, error: e instanceof Error ? e.message : String(e) })) }));
    const left = waiting.filter((w) => r.failed.some((f) => f.agent.toLowerCase() === w.agent.toLowerCase()));
    setBusy(false); setWaiting(left);
    if (left.length) setError(`${left.map(name).join(', ')}: ${r.failed[0]!.error}`);
  };

  return (
    <Drawer title="Renew your permission to act for your organizations" onClose={() => { if (!busy) setWaiting([]); }}>
      <div data-testid="contract-move-offer">
        <Note>This Home was updated. The permissions below were signed before the update and need your signature again:</Note>
        <ul>{waiting.map((w) => <li key={w.agent}>{name(w)}</li>)}</ul>
        <Note>Your {via === 'passkey' ? 'device' : 'wallet'} may ask more than once for each. Nothing else changes: the same limits, the same end dates.</Note>
        {error && <ErrorNote>{error}</ErrorNote>}
        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <Button variant="primary" disabled={busy} onClick={() => void renew()} data-testid="contract-move-renew">{busy ? 'Waiting for your signature…' : 'Renew'}</Button>
          <Button disabled={busy} onClick={() => setWaiting([])}>Not now</Button>
        </div>
      </div>
    </Drawer>
  );
}
