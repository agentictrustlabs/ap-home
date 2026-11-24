'use client';
// Spec 400 W2 (B4) — ONE SCREEN OF EVERY GRANT an agent issued: apps (Home MCP connections among them), members,
// friendships, standing grants to runtimes, a coach's study grant — who holds it, what it permits, its digest, and the
// chain's word on whether it is revoked. The ACL a peer platform shows, made of our grants. Revoke here: an on-chain
// grant is revoked by its ISSUER'S OWN ACCOUNT (`revokeDelegationByOwner`, signed by the person's credential — which
// custodies the organizations they steward too); the chain refuses it everywhere after. Neither the list nor that act
// needs a harness agent (an estate may run none — Global.Church, by design). Only a row that is not an on-chain grant
// (an account at a company) is retired through the Ask, and where the estate has no harness agent that row says so.
import { useCallback, useEffect, useState } from 'react';
import type { Address } from '@agenticprimitives/types';
import { useSession } from '../../context/session';
import { Section, List, Row, Empty, ErrorNote, Note, Button, Chip, Mono, Meta, SkeletonRows } from '../../ui';
import { AgentName } from '../shared/AgentName';
import { askCommand } from '../../home/ask-command';
import { auditGrants, readGrantWire, type GrantsAudit, type GrantRow } from '../../home/grants-harness';
import { revokeGrantedDelegation } from '../../connect-client';
import { signHashFor, type Via } from '../../home/onboarding';
import { orgAppReadGrants, type WiredGrantRow } from '../../home/org-app-grants';

const KIND_WORDS: Record<string, string> = { app: 'app', member: 'member', friend: 'friend', service: 'service', runtime: 'runtime', coach: 'coach', plane: 'plane', 'account-at-company': 'account at a company' };

/** An on-chain grant (its digest is a delegation hash) — revoked by its issuer's own account, no Ask involved. */
const onChain = (g: GrantRow) => /^0x[0-9a-f]{64}$/i.test(g.digest);
/** Who holds it: an app's row names the app (its workspace agent's address is in the digest's wire); others the agent. */
const holderOf = (g: GrantRow) => (g.kind === 'app' && g.holderName ? g.holderName : /^0x[0-9a-f]{40}$/i.test(g.holder) ? <AgentName address={g.holder} /> : g.holderName ?? g.holder);

export function GrantsPanel({ subject }: { subject?: string }) {
  const { session, agentAddress } = useSession();
  const [audit, setAudit] = useState<GrantsAudit | null>(null);
  const [harness, setHarness] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!session || !agentAddress) return;
    setBusy(true); setError(null);
    const r = await auditGrants({ person: agentAddress as Address, session: { token: session.token }, ...(subject ? { subject } : {}) });
    // An ORGANIZATION's app read grants minted at connect (Gather's listing read, whitelabel `org_read_grant`) live on
    // the steward's org link in this Home, not on the org's object — read beside the audit, merged by digest.
    const linked = r.ok && r.audit.why === 'stewardship' ? await orgAppReadGrants(session.token, r.audit.subject) : null;
    setBusy(false);
    if (!r.ok) { setError(r.error); return; }
    const have = new Set(r.audit.grants.map((g) => g.digest.toLowerCase()));
    const grants = [...(linked?.ok ? linked.rows.filter((g) => !have.has(g.digest.toLowerCase())) : []), ...r.audit.grants];
    setAudit({ ...r.audit, grants, total: grants.length, count: grants.filter((g) => !g.revoked).length });
    setHarness(r.harness);
    if (linked && !linked.ok) setError(`The app grants this organization made when it connected could not be read: ${linked.error}`);
  }, [session, agentAddress, subject]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const onDone = () => { void load(); };
    window.addEventListener('ap:ask-done', onDone);
    return () => window.removeEventListener('ap:ask-done', onDone);
  }, [load]);

  const revoke = async (g: GrantRow) => {
    if (!session || !audit) return;
    if (!onChain(g)) {
      askCommand({ toolId: 'access.grant.revoke', args: { digest: g.digest, ...(audit.subject ? { holder: audit.subject } : {}) }, message: `revoke the ${KIND_WORDS[g.kind] ?? g.kind} grant ${g.holderName ?? g.holder} holds (${g.digest.slice(0, 12)}…)` });
      return;
    }
    if (!window.confirm(`Revoke the ${KIND_WORDS[g.kind] ?? g.kind} grant ${g.holderName ?? g.holder} holds? It takes effect on chain immediately — refused everywhere, not only here.`)) return;
    setBusy(true); setError(null);
    try {
      // A row read from the org link carries its wire; any other is fetched from the org's object by digest.
      const carried = (g as Partial<WiredGrantRow>).wire;
      const w = carried ? { ok: true as const, wire: carried } : await readGrantWire({ session: { token: session.token }, subject: audit.subject, digest: g.digest });
      if (!w.ok) { setError(`The grant was not revoked: ${w.error}`); return; }
      const via = (session.via ?? 'passkey').toLowerCase() as Via;
      const r = await revokeGrantedDelegation(w.wire, await signHashFor(via, w.wire.delegator, { token: session.token }));
      if (!r.ok) { setError(`The grant was not revoked: ${r.error}`); return; }
    } catch (e) { setError(`The grant was not revoked: ${e instanceof Error ? e.message : 'revoke failed'}`); return; }
    finally { setBusy(false); }
    void load();
  };

  const live = audit?.grants.filter((g) => !g.revoked) ?? [];
  const gone = audit?.grants.filter((g) => g.revoked) ?? [];
  return (
    <>
      {error && <ErrorNote>{error}</ErrorNote>}
      {/* STRUCTURE FIRST (owner, 2026-10-02): render the "Grants issued" section immediately with skeleton rows while
          the audit read is out, so the page looks complete rather than blank until it lands. A FAILED read says so in
          the section — skeletons forever would read as "still loading". */}
      <Section title="Grants issued" {...(audit ? { count: live.length, aside: <Meta>{audit.subjectName ?? audit.subject} · {audit.why === 'self' ? 'your own agent' : 'you steward this agent'}</Meta> } : {})}>
        {audit === null ? (error ? <Empty title="The grants could not be read">{error}</Empty> : <SkeletonRows rows={3} />) : (
          live.length === 0 ? <Empty title="No live grants">{audit.note ?? 'This agent has issued no grant its records can enumerate.'}</Empty> : (
            <List>
              {live.map((g) => (
                <Row key={g.digest} title={<span><Chip>{KIND_WORDS[g.kind] ?? g.kind}</Chip> {holderOf(g)}</span>}
                  meta={<span>{g.what}{g.issuedAt ? ` · since ${new Date(g.issuedAt).toLocaleDateString()}` : ''}</span>}
                  side={<span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}><Mono title={g.digest}>{g.digest.slice(0, 14)}…</Mono>{onChain(g) || harness
                    ? <Button size="sm" variant="danger" onClick={() => void revoke(g)} disabled={busy}>Revoke</Button>
                    : <span title="Retiring this row runs through the Ask, and this estate runs no harness agent"><Meta>revoke: not on this estate</Meta></span>}</span>} />
              ))}
            </List>
          ))}
        </Section>
      {gone.length > 0 && (
        <Section title="Revoked" count={gone.length}>
          <List>
            {gone.map((g) => (
              <Row key={g.digest} title={<span><Chip tone="warn">{KIND_WORDS[g.kind] ?? g.kind}</Chip> {holderOf(g)}</span>} meta={<span>{g.what} · revoked on chain</span>} side={<Mono title={g.digest}>{g.digest.slice(0, 14)}…</Mono>} />
            ))}
          </List>
        </Section>
      )}
      <Note>A grant here is a delegation this agent signed. Revoking it is an on-chain act — it stops working at every gate that checks, not only at this Home.</Note>
    </>
  );
}
