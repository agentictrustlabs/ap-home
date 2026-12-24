import { issuerIntent, type HolderIntent } from './federated-holder.js';
import { emailIssuer } from './holder-email-policy.js';
import { privateCredentialJson } from './private-credential-service';
// Cloudflare private service bindings only. No HTTP fallback, browser-provided
// roots, bearer passthrough to issuers, or credential sent to the sponsor.
import {
  createHomeCredentialJourney, type HomeScope, type JourneyOptions,
  type PrivateIssuers, type ProtectedNaming,
} from './federated-credentials';
import { createHomeOfferVerifier, type HomeIssuerProfile, type IssuerProfiles, type HomeOfferReaders, type VerifiedStatusPair } from './federated-offers';

interface Service { fetch(request: Request): Promise<Response> }
export interface FederatedHomeEnv {
  FEDERATED_HOME_ORIGIN?: string;
  FEDERATED_CREDENTIALS_PROFILE?: string;
  FEDERATED_HOLDER?: Service;
  FEDERATED_ISSUERS?: Service;
  FEDERATED_RECEIPTS?: Service;
  FEDERATED_TRUST?: Service;
  FEDERATED_PROTECTED_NAMING?: string;
  FEDERATED_SPONSOR?: Service;
}
type Profile = { audience: string; profiles: IssuerProfiles<HomeIssuerProfile> };

function privatePost(service: Service | undefined, host: string) {
  return async function post<T>(path: string, body: object): Promise<T> {
    if (!service) throw new Error('missing_private_service');
    const url = 'https://' + host + '.internal/' + path;
    const pair = host === 'trust' && path === 'status';
    const headers = new Headers({ 'content-type': 'application/json' });
    if (pair) headers.set('x-ap-status-pair', '1');
    const res = await service.fetch(new Request(url, {
      method: 'POST', redirect: 'manual', headers, body: JSON.stringify(body),
    }));
    if (res.status !== 200 || res.redirected || !/^application\/json(?:;|$)/i.test(res.headers.get('content-type') ?? ''))
      throw new Error('credential_service_refused');
    return await privateCredentialJson(res, pair ? 1048576 : 524288) as T;
  };
}

export function privateIssuers<Proof>(service: Service): PrivateIssuers<Proof> {
  const post = privatePost(service, 'issuers');
  return {
    send: proof => post('send', { proof }),
    confirm: (proof, challenge, code) => post('confirm', { proof, challenge, code }),
    resume: (proof, challenge) => post('resume', { proof, challenge }),
    registered: (proof, operationId) => post('registered', { proof, operationId }),
    offer: (proof, offerRef) => post('offer', { proof, offerRef }),
    receipt: async (proof, receiptRef) => (await post<{receipt: string}>('receipt', { proof, receiptRef })).receipt,
  };
}

/** Called with only the exact custody-grade Home identity verified by the A2A runtime. */
export function federatedHome(
  env: FederatedHomeEnv, identity: Omit<HomeScope, 'audience'>, session: string, vault: JourneyOptions<string>['vault'], now: () => number = Date.now,
  consent?: (intent:HolderIntent) => Promise<string>,
) {
  if (!env.FEDERATED_CREDENTIALS_PROFILE || !env.FEDERATED_ISSUERS || !env.FEDERATED_RECEIPTS ||
      !env.FEDERATED_HOLDER || !env.FEDERATED_TRUST || env.FEDERATED_RECEIPTS === env.FEDERATED_ISSUERS)
    throw new Error('incomplete_credential_bindings');
  const { audience, profiles } = JSON.parse(env.FEDERATED_CREDENTIALS_PROFILE) as Profile;
  if (!profiles?.EmailVerified || (env.FEDERATED_PROTECTED_NAMING === 'true' && !profiles.NameRegistered))
    throw new Error('incomplete_issuer_profiles');
  const scope = { ...identity, audience };
  const holder = privatePost(env.FEDERATED_HOLDER, 'holder');
  const issuerService = env.FEDERATED_ISSUERS;
  async function prepareEmail() {
    // Only the estate's public audience. No session, mailbox, or proof.
    // This hint confers no authority. Older issuers can ignore the request.
    try {
      const response = await issuerService.fetch(new Request('https://issuers.internal/prepare-email', {
        method:'POST', redirect:'manual', headers:{'x-ap-audience':audience},
      }));
      await response.body?.cancel();
    } catch { /* Actual issuance always requires an independent live check. */ }
  }
  const receipt = privatePost(env.FEDERATED_RECEIPTS, 'issuers');
  const trust = privatePost(env.FEDERATED_TRUST, 'trust');
  const readers: HomeOfferReaders = {
    resolveFacet: (keyId, context) => trust('facet', { keyId, context }),
    fetchStatusList: async url => {
      const result = await trust<{jwt:string} | VerifiedStatusPair>('status', { url });
      // Older private readers ignore the pair header and return one JWT.
      if ('jwt' in result) {
        if (Object.keys(result).length !== 1 || typeof result.jwt !== 'string') throw Error('invalid_status');
        return result.jwt;
      }
      return result;
    },
    resolveProtectedRole: (type, query) => trust('grant', { type, query }),
    verifyOwner: async request => (await trust<{verified: boolean}>('owner', request)).verified === true,
  };
  let sponsorship: ProtectedNaming | undefined;
  if (env.FEDERATED_PROTECTED_NAMING === 'true') {
    if (!env.FEDERATED_SPONSOR || env.FEDERATED_SPONSOR === env.FEDERATED_HOLDER)
      throw new Error('missing_sponsorship_binding');
    const sponsor = privatePost(env.FEDERATED_SPONSOR, 'sponsor');
    sponsorship = {
      quote: (name, scope) => sponsor('quote', { name, scope }),
      authorized: async (quote, request) =>
        (await holder<{authorized: boolean}>('authorize', { session, scope, quote, request })).authorized === true,
      present: async (offer, quote, request) =>
        (await holder<{proof: string}>('present', { session, scope, offer, quote, request })).proof,
      settle: (quote, proof) => sponsor('settle', { quote, proof }),
      reconcile: quote => sponsor('reconcile', { quote }),
    };
  } else if (env.FEDERATED_PROTECTED_NAMING && env.FEDERATED_PROTECTED_NAMING !== 'false')
    throw new Error('invalid_sponsorship_setting');
  const journey = createHomeCredentialJourney<string>({
    ...scope, now, vault, sponsorship, issuers: privateIssuers(env.FEDERATED_ISSUERS),
    checks: {
      async open(email, scope, previous) {
        const fields = { email, scope, ...(previous ? { previous } : {}) };
        const approved = consent ? await consent({operation:'open',...fields}) : session;
        return holder('open', { session:approved, ...fields });
      },
      async restartable(scope, connection) {
        const approved = consent ? await consent({operation:'mailbox-status',scope,connection}) : session;
        const result = await holder<{ restartable: boolean }>('mailbox-status', { session:approved, scope, connection });
        return Object.keys(result).length === 1 && result.restartable === true;
      },
      proof: async cmd => {
        const approved = consent && cmd.purpose==='email.connect'
          ? await consent(issuerIntent(scope,cmd,{EmailVerified:emailIssuer(env.FEDERATED_CREDENTIALS_PROFILE)}))
          : session;
        const [{ proof }] = await Promise.all([
          holder<{ proof: string }>('proof', { session:approved, scope:cmd }),
          consent && cmd.purpose==='email.connect' ? prepareEmail() : undefined,
        ]);
        if (typeof proof !== 'string' || !proof || proof === session) throw new Error('holder_proof_required');
        return proof;
      },
      receipt: async (jwt, expected) =>
        (await receipt<{verified: boolean}>('verify-receipt', { jwt, expected })).verified === true,
      verify: createHomeOfferVerifier({ ...readers, profiles, now }),
    },
  });
  return {
    async act(action: Parameters<typeof journey.act>[0]) {
      const view = await journey.act(action);
      return view.email === 'valid' ? { ...view, emailIssuerDid: profiles.EmailVerified.did } : view;
    },
  };
}

// The holder's private service validates and displays the exact payment digest,
// audience, policy, terms and current verifier grant before any protected read.
// Only the one-use presentation handle comes back to Home.
export async function approveEstateBadge(
  env: FederatedHomeEnv, identity: Omit<HomeScope, 'audience'>, session: string,
  request: { consent?: unknown; challenge?: Record<string, unknown> },
) {
  const challenge = request.challenge;
  if (request.consent !== true || !challenge || challenge.subject !== identity.subject ||
      typeof challenge.requestDigest !== 'string' || !/^0x[a-f0-9]{64}$/.test(challenge.requestDigest) ||
      typeof challenge.expiry !== 'number' || !Number.isSafeInteger(challenge.expiry) ||
      challenge.expiry * 1000 <= Date.now() || challenge.expiry * 1000 > Date.now() + 30_000 ||
      Object.keys(challenge).sort().join(',') !== 'audience,credits,expiry,nonce,payment,policy,requestDigest,subject')
    throw new Error('invalid_badge_request');
  const holder = privatePost(env.FEDERATED_HOLDER, 'holder');
  const r = await holder<{ presentationRef: string; requestDigest: string }>('approve-badge', {
    session, identity, challenge, purpose: 'estate.pay', consent: true,
  });
  if (r.requestDigest !== challenge.requestDigest || typeof r.presentationRef !== 'string' ||
      !/^[a-zA-Z0-9_-]{22,128}$/.test(r.presentationRef)) throw new Error('approval_refused');
  return { presentationRef: r.presentationRef };
}
