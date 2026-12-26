// THE PRESENTER (Ring 0 spec 467 §4): the one party that can have a person's credential presentation signed.
//
// The estate's presentation key is in the key service, under a role that signs presentations and nothing else. The key
// service signs only under evidence that names one digest, one verifier and one request; that evidence is written by the
// release signer on the operator's host, only for this Worker's token. This Worker decides whether to ask.
//
// It is asked with the person's signed approval, the request and the credentials, and it is told nothing it takes on
// trust. It works out the request's digest and the credential set itself; judges her approval over exactly those, at a
// verified head (her agent signed it, it is live, unrevoked, and she granted it to THIS estate's agent); spends it; and
// builds the documents that are signed. So whoever asks never chooses the bytes, and a stolen approval shows only what
// she approved to the verifier she approved, once.
//
// It cannot issue: it holds no issuing caller. It keeps no credential: they pass through memory to be signed over.
import { createPresentationRelease, hashDelegation, type Delegation, type MethodAuthorizationChecks } from '@agenticprimitives/delegation';
import { credentialSetOf, requestDigestOf, signPresentations, type SigningOrder } from '@ap-federation/credential-request';
import { PRESENTATION_APPROVAL_SECONDS, presentationStep } from '@ap-home/shared/presentation-approval';
import { z } from 'zod';
import { toHex, type Address, type Hex } from 'viem';
import { wire } from './authority.js';

const address = z.string().regex(/^0x(?!0{40}$)[a-f0-9]{40}$/).transform((v) => v as Address);
const origin = z.url({ protocol: /^https$/ }).refine((u) => new URL(u).origin === u);
const window = z.strictObject({ tokenHash: z.string().regex(/^[0-9a-f]{64}$/), validFrom: z.number().int().positive(), expiresAt: z.number().int().positive() });
export const presenterConfig = z.strictObject({
  kms: z.strictObject({ baseUrl: origin, tenantId: z.string().regex(/^[a-z][a-z0-9-]{1,62}$/), keyId: z.uuid(), 
    publicKeyJwk: z.strictObject({ kty: z.literal('EC'), crv: z.literal('P-256'), x: z.string().regex(/^[\w-]{43}$/), y: z.string().regex(/^[\w-]{43}$/) }) }),
  chainId: z.number().int().positive(),
  /** The estate's agent: the only one a person's approval may name. */
  actor: address,
  enforcers: z.strictObject({ delegationManager: address, digestBinding: address, allowedMethods: address, allowedTargets: address, timestamp: address, value: address }),
  caller: window,
});
export type PresenterConfig = z.output<typeof presenterConfig>;

const jws = z.string().max(64 * 1024).regex(/^[\w-]+\.[\w-]+\.[\w-]+$/);
const order = z.strictObject({
  holder: address, approval: wire,
  request: z.strictObject({ clientId: z.string().max(512), nonce: z.string().max(256), responseUri: z.url({ protocol: /^https$/ }).max(1024),
    asked: z.array(z.strictObject({ id: z.string().regex(/^[\w-]{1,64}$/), typeId: z.string().min(1).max(512) })).min(1).max(8) }),
  credentials: z.record(z.string(), jws),
  holderKeyStatement: z.record(z.string(), z.unknown()),
});

export interface PresenterPorts {
  /** Unix seconds. */
  now(): number;
  /** The chain at one verified head, taken for this judgement. */
  checks(): Promise<MethodAuthorizationChecks>;
  /** True once per approval, ever. */
  spend(approval: string): Promise<boolean>;
  /** The release signer: evidence for one signature. */
  evidence(i: { digest: string; venue: string; request: string; holder: string; until: number }): Promise<string>;
  /** The key service: one signature under that evidence. */
  sign(message: Uint8Array, evidence: { audience: string; evidenceToken: string }): Promise<Uint8Array>;
}

export function createPresenter(config: PresenterConfig, ports: PresenterPorts) {
  return async (input: unknown): Promise<{ presentations: Record<string, string> }> => {
    const parsed = order.safeParse(input);
    if (!parsed.success) throw Error('presentation_malformed');
    const o = parsed.data, approval = o.approval as Delegation;
    const terms = { audience: o.request.clientId, requestDigest: await requestDigestOf(o.request), credentialSet: await credentialSetOf(o.credentials), count: o.request.asked.length };
    const release = createPresentationRelease({ mandate: approval, chain: [], holder: o.holder, actor: config.actor, enforcers: config.enforcers,
      checks: await ports.checks(), now: ports.now, signer: { sign: async () => { throw Error('presentation_refused'); } } as never });
    const decision = await release.judge(presentationStep(terms));
    if (decision.decision !== 'allow') throw Error('presentation_not_approved');
    if (!(await ports.spend(hashDelegation(approval, config.chainId, config.enforcers.delegationManager)))) throw Error('presentation_already_signed');
    const until = ports.now() + PRESENTATION_APPROVAL_SECONDS;
    const signing: SigningOrder = { holder: `did:pkh:eip155:${config.chainId}:${o.holder}`, request: o.request, credentials: o.credentials, holderKeyStatement: o.holderKeyStatement };
    return { presentations: await signPresentations(signing, { publicJwk: config.kms.publicKeyJwk, sign: async (message) => {
      const digest = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(message)))) as Hex;
      const evidenceToken = await ports.evidence({ digest, venue: terms.audience, request: terms.requestDigest, holder: o.holder, until });
      return ports.sign(message, { audience: terms.audience, evidenceToken });
    } }, ports.now()) };
  };
}
export type Presenter = ReturnType<typeof createPresenter>;
