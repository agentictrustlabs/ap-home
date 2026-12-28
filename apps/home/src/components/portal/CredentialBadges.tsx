'use client';
// BADGES — the verifiable credentials an agent holds, for a person and for an organization alike (the parsing and the
// claims about what was checked are in `lib/credential-badges.ts`). Read-only: badges are issued by their issuers'
// acts (an organization's `credential.issue`, a countersigned relationship, a wallet's issuance) and land where they
// already live — the holder's vault and Library. Nothing is copied here; each source is read on open and, when it
// cannot be read, says so in words beside the badges that could (no source stands in for another — ADR-0013).
import { useEffect, useState } from 'react';
import { createPublicClient, http, type Hex } from 'viem';
import { verifyRelationshipCredential, type RelationshipCredentialV1 } from '@agenticprimitives/agent-relationships';
import { classifiedSignatureVerifier } from '@ap-home/shared/classified-signature';
import { Section, Card, Empty, Unknown, Meta, Chip, SkeletonRows, dayLabel } from '../../ui';
import { OrganizationMembership } from './OrganizationMembership';
import { AgentName } from '../shared/AgentName';
import { CHAIN, CHAIN_ID } from '../../lib/chain';
import { PRIVATE_HOME_CREDENTIALS } from '../../lib/home-routing';
import {
  badgeFromVaultRecord, isCredentialRecordType, mergeValidations, receivedBadge, revokedDigests, w3cBadge,
  RECEIVED_CREDENTIAL_PREFIX, RELATIONSHIP_CREDENTIAL_PREFIX, organizationMembershipBadge, type Badge,
} from '../../lib/credential-badges';
import { verifyWorkspaceCredential, type ReceivedCredentialV1 } from '@ap-home/shared/myorgwallet-issuer';

/** Where a holder's badges are read from. The page supplies the reads its standing allows (her session for her own
 *  vault; the stewardship delegation for an organization's). */
export interface BadgeSources {
  holder: string;
  listVault: () => Promise<Array<{ record_type: string }>>;
  readVault: (recordType: string) => Promise<unknown>;
  /** The Library's W3C credentials, already signature-checked by the reader. Absent ⇒ that source is not offered. */
  listLibrary?: () => Promise<Array<{ hash: string; type: string; platform?: string; document?: Parameters<typeof w3cBadge>[0]['document'] }>>;
}

const rpc = () => createPublicClient({ chain: CHAIN, transport: http('/a2a/rpc') });

/** Upgrade a held relationship badge to verified (or unverified, with the reason) by checking both signatures. */
async function checkRelationship(badge: Badge, data: unknown): Promise<Badge> {
  if (badge.status !== 'held') return badge;
  const verifier = classifiedSignatureVerifier(rpc());
  const r = await verifyRelationshipCredential(
    data as RelationshipCredentialV1,
    (address, hash, signature) => verifier.verifyHash({ address: address as Hex, hash: hash as Hex, signature: signature as Hex }),
    { chainId: CHAIN_ID },
  ).catch((e: unknown) => ({ ok: false as const, reason: e instanceof Error ? e.message : 'the check could not run' }));
  return r.ok
    ? { ...badge, status: 'verified', basis: 'Countersigned: both agents\' signatures were checked against their Smart Agents when this page read it. Its terms stay private.' }
    : { ...badge, status: 'unverified', basis: `Held, but the check failed: ${r.reason}.` };
}

/** A credential the holder's agent received: its issuer signature and its subject are checked again in this read. */
async function checkReceived(recordType: string, data: unknown, holder: string): Promise<Badge | null> {
  const r = data as Partial<ReceivedCredentialV1> | null;
  if (!r || r.type !== 'ap.credential-received.v1' || typeof r.envelope !== 'string' || !r.hash) return null;
  try {
    const draft = await verifyWorkspaceCredential(
      { sdJwt: r.envelope, delivery: r.delivery!, binding: r.binding!, salt: r.salt! }, holder as Hex, r.hash, rpc() as never);
    return receivedBadge(recordType, draft, true, r.receivedAt);
  } catch (e) {
    return receivedBadge(recordType, null, e instanceof Error ? e.message : 'the check could not run');
  }
}

export async function readVaultBadges(src: BadgeSources, personal: boolean): Promise<Badge[]> {
  const refs = await src.listVault();
  const types = refs.map((r) => r.record_type);
  const revoked = revokedDigests(types);
  const out = await Promise.all(types.filter(isCredentialRecordType).map(async (t) => {
    const data = await src.readVault(t).catch(() => null);
    if (data && t.startsWith(RECEIVED_CREDENTIAL_PREFIX)) return checkReceived(t, data, src.holder);
    const badge = data ? badgeFromVaultRecord(t, data, src.holder, revoked) : null;
    if (!badge) return null;
    return t.startsWith(RELATIONSHIP_CREDENTIAL_PREFIX) ? checkRelationship(badge, data) : badge;
  }));
  if (personal && PRIVATE_HOME_CREDENTIALS) out.push(...types.map(organizationMembershipBadge));
  return out.filter((b): b is Badge => b !== null);
}

const STATUS_CHIP: Record<Badge['status'], { tone?: 'ok' | 'warn' | 'danger'; label: string }> = {
  verified: { tone: 'ok', label: 'Verified' },
  held: { label: 'Held' },
  stored: { label: 'Stored' },
  revoked: { tone: 'danger', label: 'Revoked' },
  unverified: { tone: 'warn', label: 'Not verified' },
};
const KIND_LABEL: Record<Badge['kind'], string> = {
  relationship: 'Relationship credential',
  anonymous: 'Anonymous credential',
  w3c: 'Verifiable credential',
  account: 'Account credential',
};

function BadgeCard({ badge }: { badge: Badge }) {
  const chip = STATUS_CHIP[badge.status];
  return (
    <Card testId="credential-badge" head={<Chip {...(chip.tone ? { tone: chip.tone } : {})} title={badge.basis}>{chip.label}</Chip>} title={badge.title}>
      <Meta>{KIND_LABEL[badge.kind]}</Meta>
      {badge.issuer && <div style={{ marginTop: 6 }}><Meta>Issued by </Meta><AgentName address={badge.issuer} /></div>}
      {badge.issuedAt && Number.isFinite(Date.parse(badge.issuedAt)) && <div><Meta>Since {dayLabel(badge.issuedAt)}</Meta></div>}
      {badge.statement && <p style={{ margin: '6px 0 0' }}>{badge.statement}</p>}
      {badge.validation && (
        <p data-testid="badge-validation" style={{ margin: '6px 0 0' }}>
          <Chip tone="ok">Validated</Chip>{' '}
          Validated by {badge.validation.validatorName || <AgentName address={badge.validation.validator} />}
          {badge.validation.by ? ` · ${badge.validation.by}` : ''}
          {badge.validation.at && Number.isFinite(Date.parse(badge.validation.at)) ? ` · ${dayLabel(badge.validation.at)}` : ''}
        </p>
      )}
      {badge.claims && badge.claims.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 6 }}>
          {badge.claims.map((c) => <Chip key={c}>{c}</Chip>)}
        </div>
      )}
      <p className="ui-meta" style={{ margin: '8px 0 0' }}>{badge.basis}</p>
      {badge.kind === 'account' && <OrganizationMembership recordKey={badge.id} />}
    </Card>
  );
}

type Read<T> = { state: 'loading' } | { state: 'ok'; value: T } | { state: 'error'; error: string };

export function CredentialBadges({ sources, whose }: { sources: BadgeSources; whose: 'your' | 'this organization\'s' }) {
  const [vault, setVault] = useState<Read<Badge[]>>({ state: 'loading' });
  const [library, setLibrary] = useState<Read<Badge[]> | null>(sources.listLibrary ? { state: 'loading' } : null);

  useEffect(() => {
    let live = true;
    setVault({ state: 'loading' });
    void readVaultBadges(sources, whose === 'your')
      .then((value) => { if (live) setVault({ state: 'ok', value }); })
      .catch((e: unknown) => { if (live) setVault({ state: 'error', error: e instanceof Error ? e.message : 'read failed' }); });
    if (sources.listLibrary) {
      setLibrary({ state: 'loading' });
      void sources.listLibrary()
        .then((refs) => { if (live) setLibrary({ state: 'ok', value: refs.map(w3cBadge) }); })
        .catch((e: unknown) => { if (live) setLibrary({ state: 'error', error: e instanceof Error ? e.message : 'read failed' }); });
    }
    return () => { live = false; };
  }, [sources, whose]);

  // The person page reads federation credentials in its own, separately authorized card.
  const personal = whose === 'your';
  const loading = vault.state === 'loading' || library?.state === 'loading';
  const badges = mergeValidations([...(vault.state === 'ok' ? vault.value : []), ...(library?.state === 'ok' ? library.value : [])])
    .sort((a, b) => (b.issuedAt ?? '').localeCompare(a.issuedAt ?? ''));

  return (
    <Section title={personal ? 'Other credentials' : 'Held credentials'} count={badges.length || undefined}
      aside={personal ? <span>From your vault and Library</span> :
        <span>verifiable credentials {whose} agent holds — issued by others, kept in {whose} vault</span>}>
      {vault.state === 'error' && <Unknown partial={badges.length > 0} read={<>the vault could not be read ({vault.error})</>} />}
      {library?.state === 'error' && <Unknown partial={badges.length > 0} read={<>the Library&rsquo;s credentials could not be read ({library.error})</>} />}
      {badges.length > 0 ? (
        <div data-testid="credential-badges" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 12 }}>
          {badges.map((b) => <BadgeCard key={b.id} badge={b} />)}
        </div>
      ) : loading ? (
        <SkeletonRows rows={2} />
      ) : vault.state === 'ok' && (library === null || library.state === 'ok') ? (
        personal ? <Empty title="No other credentials yet">
          Memberships and signed relationships will appear here when you receive them.
        </Empty> : <Empty title="No credentials yet">
          A credential is issued by another agent — an organization vouching for its member, a countersigned
          relationship, a verified account. When one is issued it is delivered here.
        </Empty>
      ) : null}
    </Section>
  );
}
