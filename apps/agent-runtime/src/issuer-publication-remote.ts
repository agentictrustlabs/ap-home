// THE ESTATE'S LIST PUBLISHER WITHOUT A KEY-SERVICE CALLER (Ring 0 spec 465 §6.2.3). The Worker twin of
// issuer-publication-custody.ts: the same publication (three lists, one revision, every check of issuer-status-set.ts),
// with one difference. That file signs at the key service itself, so it can only run on the operator's host. This one
// builds the UNSIGNED material and asks the estate station's publication process for the four signatures, once
// (evidence/estate-publication-broker.ts; its listener is estate-publication-server.ts, loopback 8799).
//
// WHY. The estate's list keys and revision key are in the estate's tenant on the isolated key-service listener. That
// listener is reached only from the operator's host. The shared key service this Worker can reach signs neither
// `ES256_STATUS_SHA256` nor `ES256_STATUS_REVISION_SHA256`. So this Worker holds NO key-service token for a list or a
// revision: one caller token for the station, and four pinned public keys.
//
// One request per publication
//   sent      the head being published, and the three lists' signing inputs (`header.payload`, built here from the
//             issuer vault's own slots);
//   returned  four raw signatures. The station builds the revision's signing input itself, because a revision binds
//             the SHA-256 of each signed list; this Worker rebuilds the same bytes with Core and verifies.
// Nothing is kept unless every signature verifies against its pinned key: each list against its facet's anchored
// public key (issuer-publish.ts `signStatusList`), the revision against the pinned revision key (`verifyRevision`).
import { p256JwkThumbprint } from '@agenticprimitives/key-custody';
import { createStatusPublisher } from './issuer-publish.js';
import type { PublicationCore } from './issuer-publication-custody.js';
import type { IssuerStatusSource, PublicationService, PublisherConfig, StatusRevisionInput, VerifiedStatusHead } from './issuer-status-set.js';
import type { ListPurpose, RevisionHead } from './evidence/estate-publication-broker.js';

type PublicKey = { kty: string; crv: string; x: string; y: string };
const PURPOSES = ['revocation', 'suspension', 'token'] as const;

export interface RemotePublication {
  publisher: Omit<PublisherConfig, 'signerFor'>;
  source: IssuerStatusSource;
  core: Pick<PublicationCore, 'issueStatusRevision' | 'verifyStatusRevision'>;
  /** The revision's publication key id and its pinned public key. */
  publicationKeyId: string;
  publicKeyJwk: PublicKey;
  /** The vault's own check at each release: the journal's final head is this one, and the scheduled act is running. */
  authorizeRelease(head: VerifiedStatusHead): Promise<boolean>;
  /** The estate station's publication process (evidence/estate-publication-broker.ts `estatePublicationClient`). */
  sign(request: { head: RevisionHead; lists: Record<ListPurpose, string> }): Promise<Record<ListPurpose | 'revision', Uint8Array>>;
}

function thumbprint(jwk: unknown): string {
  const key = jwk as PublicKey;
  if (key?.kty !== 'EC' || key.crv !== 'P-256' || 'd' in key || ![key.x, key.y].every((v) => typeof v === 'string' && /^[\w-]{43}$/.test(v))) throw Error('publication_key_invalid');
  return p256JwkThumbprint(key);
}

/** Which of the three lists a signing input is, read from the bytes this Worker itself just built. */
function purposeOf(input: string): ListPurpose {
  const part = (segment: string) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(segment.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)))) as Record<string, unknown>;
  const [header, payload] = input.split('.') as [string, string];
  if (part(header)['typ'] === 'statuslist+jwt') return 'token';
  const purpose = (part(payload)['credentialSubject'] as { statusPurpose?: unknown } | undefined)?.statusPurpose;
  if (purpose !== 'revocation' && purpose !== 'suspension') throw Error('publication_list_unknown');
  return purpose;
}

export function createRemotePublication(options: RemotePublication): PublicationService & Pick<IssuerStatusSource, 'current'> {
  const { core, source, authorizeRelease, publicationKeyId, sign } = options;
  const { now, liveness, homeOrigin } = options.publisher;
  const issuer = structuredClone(options.publisher.issuer);
  const account = 'eip155:' + issuer.chainId + ':' + issuer.agent.toLowerCase();
  const publicKeyJwk = { ...options.publicKeyJwk };
  const revisionKid = thumbprint(publicKeyJwk);
  if (issuer.statusMode !== 'vault' || !/^https:\/\//.test(homeOrigin) || new URL(homeOrigin).origin !== homeOrigin ||
      !/^issuer-publication:[A-Za-z0-9._:-]{1,190}$/.test(publicationKeyId) || issuer.facets.length !== 2 || typeof sign !== 'function' ||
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
    // The three lists wait here until all three signing inputs exist. Then the station is asked ONCE.
    const waiting = new Map<ListPurpose, { input: string; resolve(signature: Uint8Array): void; reject(error: unknown): void }>();
    let asked = false, failure: Error | undefined, revision: Uint8Array | undefined;
    const fail = (error: unknown) => {
      failure ??= error instanceof Error ? error : Error('publication_refused');
      for (const list of waiting.values()) list.reject(failure);
    };
    async function ask() {
      if (asked) throw Error('publication_approval_reused');
      asked = true;
      const head = await requireCurrent();
      const answer = await sign({ head: { type: 'CredentialStatusHeadV1', issuer: head.issuer, sequence: head.sequence, count: head.count, inventoryDigest: head.inventoryDigest as `0x${string}` },
        lists: { revocation: waiting.get('revocation')!.input, suspension: waiting.get('suspension')!.input, token: waiting.get('token')!.input } });
      await requireCurrent();
      if ([...PURPOSES, 'revision' as const].some((k) => !(answer?.[k] instanceof Uint8Array) || answer[k].length !== 64)) throw Error('publication_signature_invalid');
      revision = answer.revision;
      for (const purpose of PURPOSES) waiting.get(purpose)!.resolve(answer[purpose]);
    }
    const publisher = createStatusPublisher({ issuer, homeOrigin, liveness, now, async signerFor(facet) {
      const mine = facet.suite === 'es256-sd-jwt' ? ['token'] : ['revocation', 'suspension'];
      // `signStatusList` verifies what comes back against this facet's anchored public key before it keeps the list.
      return { signer: { alg: 'ES256', async sign(message) {
        await requireCurrent();
        const input = new TextDecoder().decode(message);
        const purpose = purposeOf(input);
        if (asked || failure || waiting.has(purpose) || !mine.includes(purpose)) throw failure ?? Error('publication_approval_reused');
        return new Promise<Uint8Array>((resolve, reject) => {
          waiting.set(purpose, { input, resolve, reject });
          if (waiting.size === PURPOSES.length) ask().catch(fail);
        });
      } } };
    } }, source, { authorize, verifyRevision, async issueRevision(input) {
      const signature = revision;
      const head = await requireCurrent();
      if (!signature || head.sequence !== input.sequence) throw Error('publication_revision_refused');
      // The station built its own signing input. Core rebuilds this Worker's from the lists it verified; the
      // signature is kept only if it is the pinned revision key's over THESE bytes.
      const token = await core.issueStatusRevision({ ...input, keyId: publicationKeyId, signer: { alg: 'ES256', sign: async () => signature } });
      if (!await verifyRevision(token, input)) throw Error('publication_revision_refused');
      return token;
    } }, { together: true });
    try {
      return await publisher.publish();
    } catch (e) {
      // The station's fixed word (or the first failure) is the reason, not the list builder's summary of it.
      const reason = failure ?? e;
      fail(Error('publication_abandoned'));
      throw reason;
    }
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
