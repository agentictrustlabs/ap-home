// THE ESTATE'S LIST PUBLISHER WITHOUT A NODE HOST (Ring 0 spec 465 §6.2.3). The Worker twin of
// issuer-publication-custody.ts: the same publication (three lists, one revision, every check of issuer-status-set.ts),
// with one difference. That file signs the revision's evidence itself, with the operator's managed key, so it can
// only run on the operator's machine. This one ASKS for the evidence: the operator's revision broker
// (evidence/revision-broker.ts) reads the chain itself and signs evidence for exactly this revision's digest.
//
// Who signs what
//   the three lists   the issuer's own list keys in the key service, `ES256_STATUS_SHA256`, through the estate's
//                     `<estate>-issuer` caller. The key service parses each list and refuses an evidence token here.
//   the revision      the estate's revision key, `ES256_STATUS_REVISION_SHA256`, through the dedicated
//                     `<estate>-issuer-revision` caller, with the broker's evidence token.
// This Worker holds two caller tokens and no key. Neither caller can sign a credential or a user operation.
import { type AgenticKmsConfig, p256JwkThumbprint } from '@agenticprimitives/key-custody';
import { createStatusPublisher } from './issuer-publish.js';
import type { PublicationCore } from './issuer-publication-custody.js';
import type { IssuerStatusSource, PublicationService, PublisherConfig, StatusRevisionInput, VerifiedStatusHead } from './issuer-status-set.js';
import type { RevisionHead } from './evidence/revision-broker.js';

const PURPOSE = 'ES256_STATUS_REVISION_SHA256';
type PublicKey = { kty: string; crv: string; x: string; y: string };

export interface BrokeredPublication {
  publisher: Omit<PublisherConfig, 'signerFor'>;
  source: IssuerStatusSource;
  core: PublicationCore;
  /** The `<estate>-issuer` caller and the `<estate>-issuer-revision` caller: one tenant, one service, two tokens. */
  lists: AgenticKmsConfig;
  revisions: AgenticKmsConfig;
  /** The revision key in the key service, its publication key id and its pinned public key. */
  keyId: string;
  publicationKeyId: string;
  publicKeyJwk: PublicKey;
  /** The vault's own check at each release: the journal's final head is this one, and the scheduled act is running. */
  authorizeRelease(head: VerifiedStatusHead): Promise<boolean>;
  /** The operator's broker (evidence/revision-broker.ts `revisionEvidenceClient`). */
  evidence(request: { signingInput: string; head: RevisionHead }): Promise<string>;
}

function thumbprint(jwk: unknown): string {
  const key = jwk as PublicKey;
  if (key?.kty !== 'EC' || key.crv !== 'P-256' || 'd' in key || ![key.x, key.y].every((v) => typeof v === 'string' && /^[\w-]{43}$/.test(v))) throw Error('publication_key_invalid');
  return p256JwkThumbprint(key);
}

export function createBrokeredPublication(options: BrokeredPublication): PublicationService & Pick<IssuerStatusSource, 'current'> {
  const { core, source, authorizeRelease, publicationKeyId, keyId: revisionId, evidence } = options;
  const { now, liveness, homeOrigin } = options.publisher;
  const issuer = structuredClone(options.publisher.issuer);
  const account = 'eip155:' + issuer.chainId + ':' + issuer.agent.toLowerCase();
  const lists = { ...options.lists }, revisions = { ...options.revisions };
  const publicKeyJwk = { ...options.publicKeyJwk };
  const revisionKid = thumbprint(publicKeyJwk);
  if (issuer.statusMode !== 'vault' || !/^https:\/\//.test(homeOrigin) || new URL(homeOrigin).origin !== homeOrigin ||
      !/^issuer-publication:[A-Za-z0-9._:-]{1,190}$/.test(publicationKeyId) || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(revisionId) ||
      !lists.tenantId || revisions.tenantId !== lists.tenantId || revisions.baseUrl !== lists.baseUrl || !/^https:\/\//.test(lists.baseUrl) ||
      lists.tokenProvider === revisions.tokenProvider || issuer.facets.length !== 2 ||
      new Set([revisionId, ...issuer.facets.map((f) => f.akcsKeyId)]).size !== 3 ||
      new Set([revisionKid, ...issuer.facets.map((f) => thumbprint(f.document.facet.publicKeyJwk))]).size !== 3)
    throw Error('publication_configuration_invalid');

  const verifyRevision = async (token: string, input: StatusRevisionInput) => {
    const nowSeconds = Math.floor(now() / 1000);
    if (input.issuer !== account || input.url !== homeOrigin + '/status/revision' ||
        !await core.verifyStatusRevision(token, { ...input, keyId: publicationKeyId, publicKeyJwk, nowSeconds })) return false;
    const head = await source.current();
    return !!head && head.issuer === account && head.sequence === input.sequence && await authorizeRelease(head) === true &&
      now() < Math.min(head.freshUntilMs, input.expiresAt * 1000);
  };

  async function publish(...args: never[]) {
    if (args.length) throw Error('publication_takes_no_input');
    let original: VerifiedStatusHead | undefined;
    const authorize = async (head: VerifiedStatusHead) => {
      if (!original) original = Object.freeze({ ...head });
      const first = original;
      return head.issuer === account && head.sequence === first.sequence && head.count === first.count &&
        head.inventoryDigest === first.inventoryDigest && await authorizeRelease(first) === true && now() < Math.min(first.freshUntilMs, head.freshUntilMs);
    };
    async function requireCurrent() {
      const head = await source.current();
      if (!original || !head || !await authorize(head)) throw Error('publication_authority_denied');
      return original;
    }
    // One key-service public-key read per facet in a publication, not one per list.
    const signers = new Map<string, ReturnType<PublicationCore['createAkcsEs256Signer']>>();
    const publisher = createStatusPublisher({ issuer, homeOrigin, liveness, now, async signerFor(facet) {
      let made = signers.get(facet.akcsKeyId);
      if (!made) signers.set(facet.akcsKeyId, made = core.createAkcsEs256Signer(lists, { keyId: facet.akcsKeyId, signingPurpose: 'ES256_STATUS_SHA256' }));
      const signer = await made;
      if (thumbprint(signer.publicJwk()) !== thumbprint(facet.document.facet.publicKeyJwk)) throw Error('publication_list_key_changed');
      return { signer: { alg: 'ES256', async sign(message) {
        await requireCurrent();
        return signer.sign(message);
      } } };
    } }, source, { authorize, verifyRevision, async issueRevision(input) {
      let asked = false;
      const signer = await core.createAkcsEs256Signer(revisions, { keyId: revisionId, signingPurpose: PURPOSE, async evidence({ message }) {
        // One evidence request inside one complete publication. The broker decides; this Worker cannot sign it.
        if (asked) throw Error('publication_approval_reused');
        asked = true;
        const head = await requireCurrent();
        if (head.sequence !== input.sequence) throw Error('publication_expired');
        const evidenceToken = await evidence({ signingInput: new TextDecoder().decode(message),
          head: { type: 'CredentialStatusHeadV1', issuer: head.issuer, sequence: head.sequence, count: head.count, inventoryDigest: head.inventoryDigest as `0x${string}` } });
        await requireCurrent();
        return { audience: publicationKeyId, evidenceToken };
      } });
      if (thumbprint(signer.publicJwk()) !== revisionKid) throw Error('publication_revision_key_changed');
      const token = await core.issueStatusRevision({ ...input, keyId: publicationKeyId, signer });
      if (!asked || !await verifyRevision(token, input)) throw Error('publication_revision_refused');
      return token;
    } });
    return publisher.publish();
  }
  async function current(...args: never[]) {
    if (args.length) throw Error('publication_takes_no_input');
    const head = await source.current();
    if (!head || head.issuer !== account || !await authorizeRelease(head) || now() >= head.freshUntilMs) return null;
    const { issuer: who, sequence, count, inventoryDigest, freshUntilMs } = head;
    return { issuer: who, sequence, count, inventoryDigest, freshUntilMs };
  }
  return Object.freeze({ current, publish, verifyRevision });
}
