// Spec 470. Private operations inside the issuer's vault boundary. Never export a generic read or write.
// The authorized native batch builder and finalized registry reader are independent deployment ports.
import {
  accountAnchorCommitment, accountDigest, accountObjectFault, accountVerificationMethod, decodeAccountObject, encodeAccountObject, parseDidPkhEip155,
} from '@agenticprimitives/verifiable-credentials/account';
import type { MembershipSigningPorts } from '../../agent-runtime/src/organization-member-signing.js';
import type { MembershipPublisherPorts, MembershipDraft, createMembershipPublisher } from '../../agent-runtime/src/organization-member-publication.js';
import { eachInOrder } from './credential-status-store.js';
import type { organizationMemberStore } from './organization-member-store.js';

type Hex = `0x${string}`;
type Saved = Parameters<MembershipSigningPorts['save']>[0];
type Ref = Pick<Saved, 'reservation' | 'bindingDigest'>;
type Material = { salt: Hex; bindingDigest: string; slots: { revocation: number; suspension: number } };
type Finalized = Extract<ReturnType<ReturnType<typeof createMembershipPublisher>['receipt']>, { state: 'published' }>;
type Publication = { signed: { body: { issuer: string; agreementDigest: string; slot: number; previousDigest: string } } };
type Prepared = {
  operation: string; publication: Publication; anchorDigest: Hex;
  commitments: Hex[]; witnesses: object[]; withheld: string[];
};
export interface MembershipStationPorts {
  store: ReturnType<typeof organizationMemberStore>;
  issuer: string;
  definitionDigest: Hex;
  policyDigest: Hex;
  schedule: MembershipPublisherPorts['schedule'];
  handles(opening: Pick<Material, 'salt' | 'slots'>): { revocation: Hex; suspension: Hex };
  /** Authenticate this exact signed artifact against the issuer's protected release and live authority.
   * Refuse a withdrawn or unconfirmed job privately. Never authorize by possession of a reference. */
  released(item: Saved): Promise<boolean>;
  /** Construct the native padded tree using current status pages and the issuer's approved signing service. */
  build(input: { slot: number; previous?: Publication; commitments: Hex[] }): Promise<{
    publication: Publication; anchorDigest: Hex; witnesses: object[]; queued: Hex[];
  }>;
  /** Trusted private bulk history. Verify finality and the approved registry independently of this record. */
  confirmed(slot: number, digest: Hex): Promise<boolean>;
}

export function organizationMemberStation(p: MembershipStationPorts) {
  const account = parseDidPkhEip155(p.issuer);
  if (!account) throw Error('Invalid membership issuer');
  const { firstSlot, intervalSeconds, treeDepth, agreementDigest } = p.schedule;
  const organization = p.issuer.slice('did:pkh:'.length);
  const read = <T>(key: string) => p.store.read(key) as Promise<T | null>;
  const batch = (slot: number) => read<Prepared>('batch:' + slot);
  const material = (id: string) => read<Material>('allocation:' + id);
  const artifact = (id: string) => read<Saved>('signed:' + id);

  const allocation: MembershipSigningPorts['allocation'] = async id => {
    const { salt, slots } = await p.store.allocation(id);
    return { salt, handles: p.handles({ salt, slots }) };
  };
  const save: MembershipSigningPorts['save'] = async input => {
    const item = structuredClone(input);
    const { reservation, bindingDigest, credential, commitment } = item;
    const signed = decodeAccountObject(credential);
    if (!signed || accountObjectFault('ApCredentialV1', signed) || signed.issuer !== p.issuer || signed.agreementDigest !== agreementDigest ||
        signed.definitionDigest !== p.definitionDigest || signed.policyDigest !== p.policyDigest ||
        !Array.isArray(signed.type) || signed.type.length !== 2 || signed.type[0] !== 'VerifiableCredential' ||
        signed.type[1] !== 'OrganizationMember') return false;
    const proof = signed.proof as Record<string, unknown>;
    if (proof.proofPurpose !== 'assertionMethod' || proof.verificationMethod !== accountVerificationMethod(p.issuer)) return false;
    const claims = signed.credentialSubject as { id: string; organization: string; member: boolean };
    const who = typeof claims?.id === 'string' && parseDidPkhEip155(claims.id);
    if (!who || who.chainId !== account.chainId || who.address === account.address || claims.organization !== organization ||
        claims.member !== true || Object.keys(claims).length !== 3) return false;
    const values = await material(reservation);
    if (!values || values.bindingDigest !== bindingDigest) return false;
    const { salt, slots } = values, handles = p.handles({ salt, slots });
    const entries = signed.credentialStatus;
    if (!Array.isArray(entries) || entries.length !== 2 || entries[0]?.handle !== handles.revocation ||
        entries[1]?.handle !== handles.suspension ||
        accountAnchorCommitment({ agreementDigest: agreementDigest as Hex, issuer: p.issuer, salt,
          securedDigest: accountDigest(signed) }) !== commitment || await p.released(item) !== true) return false;
    await p.store.create('signed:' + reservation, item);
    return true;
  };

  async function prepare(d: MembershipDraft): Promise<Prepared | null> {
    const previous = d.slot === firstSlot ? null : await batch(d.slot - intervalSeconds);
    if (d.slot !== firstSlot && (!previous || previous.anchorDigest !== d.previousDigest ||
        await p.confirmed(d.slot - intervalSeconds, previous.anchorDigest) !== true)) return null;
    const withheld: string[] = [], commitments: Hex[] = [];
    // Bounded, independent reads preserve the sealed order without serializing every member.
    const eligible = await eachInOrder(d.jobs, async j => {
      const item = await artifact(j.reservation);
      return item && item.reservation === j.reservation && item.bindingDigest === j.bindingDigest &&
        item.commitment === j.commitment && await p.released(item) === true ? item.commitment : null;
    });
    eligible.forEach((commitment, i) => {
      if (commitment) commitments.push(commitment);
      else withheld.push(d.jobs[i]!.reservation);
    });
    const { publication, anchorDigest, witnesses, queued } = await p.build({
      slot: d.slot, previous: previous?.publication, commitments: [...commitments],
    });
    if (queued.length || witnesses.length !== commitments.length) return null;
    return { publication, anchorDigest, witnesses, operation: d.operation, commitments, withheld };
  }
  const stage: MembershipPublisherPorts['stage'] = async input => {
    const d = structuredClone(input);
    const { operation, slot, previousDigest, jobs } = d;
    if (d.agreementDigest !== agreementDigest || !Number.isSafeInteger(slot) || slot < firstSlot ||
        (slot === firstSlot && previousDigest !== '0x' + '0'.repeat(64)) ||
        (slot - firstSlot) % intervalSeconds !== 0 || jobs.length > 2 ** treeDepth ||
        operation !== accountDigest({ agreementDigest, slot, previousDigest, jobs })) return null;
    const stored = await batch(slot);
    const saved = stored ?? await prepare(d);
    if (!saved || saved.operation !== operation || accountDigest(saved.publication.signed) !== saved.anchorDigest) return null;
    const body = saved.publication.signed.body;
    if (body.previousDigest !== previousDigest || body.slot !== slot ||
        body.issuer !== p.issuer || body.agreementDigest !== agreementDigest) return null;
    if (!stored) await p.store.create('batch:' + slot, saved);
    return { operation, agreementDigest, slot, previousDigest, anchorDigest: saved.anchorDigest, withheld: saved.withheld };
  };
  // Only the authority may call this after revalidating the current approval and holder consent.
  async function open({ reservation, bindingDigest }: Ref, receipt: Finalized) {
    const { slot, anchorDigest, operation, commitment } = receipt;
    if (receipt.state !== 'published' || await p.confirmed(slot, anchorDigest as Hex) !== true) return null;
    const [item, values, sealed] = await Promise.all([artifact(reservation), material(reservation), batch(slot)]);
    if (!item || item.reservation !== reservation || item.bindingDigest !== bindingDigest || item.commitment !== commitment ||
        !values || values.bindingDigest !== bindingDigest || !sealed || operation !== sealed.operation ||
        sealed.anchorDigest !== anchorDigest || accountDigest(sealed.publication.signed) !== anchorDigest ||
        sealed.withheld.includes(reservation)) return null;
    const witness = sealed.witnesses[sealed.commitments.indexOf(item.commitment)];
    if (!witness) return null;
    const opening = encodeAccountObject({ salt: values.salt, slots: values.slots, witness });
    return { credential: item.credential, opening };
  }
  return { allocation, save, stage, open };
}
