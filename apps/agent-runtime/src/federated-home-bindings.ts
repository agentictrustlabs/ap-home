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
  return async function post<T>(path: string, body: object, options?: {signal?: AbortSignal; continuation?: string; onResponse?: () => void}): Promise<T> {
    if (!service) throw new Error('missing_private_service');
    const url = 'https://' + host + '.internal/' + path;
    const pair = host === 'trust' && path === 'status';
    const headers = new Headers({ 'content-type': 'application/json' });
    if (options?.continuation) headers.set('x-ap-continuation', options.continuation);
    if (pair) headers.set('x-ap-status-pair', '1');
    const res = await service.fetch(new Request(url, {
      method: 'POST', redirect: 'manual', headers, body: JSON.stringify(body), signal: options?.signal,
    }));
    options?.onResponse?.();
    if (options?.signal?.aborted) throw Error('credential_action_refused');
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

// One closure per original proof. No challenge, proof or handle is retained
// on the service, or shared with a concurrent action on this Home.
type HomeProof = {
  proof: string;
  renewal?: {
    operation: 'confirm' | 'resume'; challenge: string; deadline: number;
    next(signal: AbortSignal): Promise<string>;
  };
};

/** The same complete read, once more, after a refusal. Nothing from the first is kept. */
export async function again<T>(read: () => Promise<T>): Promise<T> {
  try { return await read(); } catch { return read(); }
}

/** A fixed stage word for the operator's timing line. Never request data. */
type Mark = (stage: string) => void;

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once:true });
    if (signal.aborted) done();
  });
}

// A holder proof lives 30 seconds and an issuance now answers in a few. The
// first renewal used to start with the request itself, so every issuance paid
// for a second consent, a second holder proof and a continuation that the
// issuer never needed. Renewal starts only for an issuance that is still
// pending after this long, well inside the first proof's life.
export const firstRenewalAfter = 12_000;

function journeyIssuers(service: Service, canceled?: AbortSignal, mark: Mark = () => {}): PrivateIssuers<HomeProof> {
  const direct = privateIssuers<string>(service);
  const post = privatePost(service, 'issuers');
  type Result = Awaited<ReturnType<typeof direct.confirm>>;
  async function finish(operation: 'confirm' | 'resume', { proof, renewal }: HomeProof, challenge: string, code?: string) {
    const body = operation === 'confirm' ? { proof, challenge, code } : { proof, challenge };
    if (!renewal) return post<Result>(operation, body);
    if (renewal.operation !== operation || renewal.challenge !== challenge || canceled?.aborted ||
        Date.now() >= renewal.deadline) throw Error('credential_action_refused');
    const continuation = crypto.randomUUID();
    const controller = new AbortController();
    const { signal } = controller;
    const stop = () => controller.abort();
    const timer = setTimeout(stop, renewal.deadline - Date.now());
    canceled?.addEventListener('abort', stop, { once:true });

    // Renew only the exact pending operation. The issuer may refuse a renewal
    // while still completing the original request under its first proof.
    async function refresh(issue: (signal: AbortSignal) => Promise<string>, deadline: number) {
      const active = () => !signal.aborted && Date.now() < deadline;
      await pause(firstRenewalAfter, signal);
      while (active()) {
        const start = Date.now();
        const fresh = await issue(signal);
        if (!active()) return;
        const response = await service.fetch(new Request('https://issuers.internal/continue-email', {
          method:'POST', redirect:'manual', signal,
          headers:{'content-type':'application/json','x-ap-continuation':continuation},
          body:JSON.stringify({proof:fresh}),
        }));
        if (response.status !== 204 || response.redirected || response.body) {
          await response.body?.cancel();
          return;
        }
        const wait = start + 7_000 - Date.now();
        if (active() && wait > 0) await pause(wait, signal);
      }
    }
    try {
      mark('issuer');
      const pending = post<Result>(operation, body, { continuation, signal:canceled, onResponse:stop });
      // Do not block a completed confirmation on another proof. Aborting
      // cancels holder and continuation fetches and clears any interval wait.
      void refresh(renewal.next, renewal.deadline).catch(stop);
      return await pending;
    } finally {
      mark('issuer_answered');
      stop();
      clearTimeout(timer);
      canceled?.removeEventListener('abort', stop);
    }
  }
  return {
    send: ({proof}) => direct.send(proof),
    confirm: (p, challenge, code) => finish('confirm', p, challenge, code),
    resume: (p, challenge) => finish('resume', p, challenge),
    registered: ({proof}, id) => direct.registered(proof, id),
    offer: ({proof}, ref) => direct.offer(proof, ref),
    receipt: ({proof}, ref) => direct.receipt(proof, ref),
  };
}

/** Called with only the exact custody-grade Home identity verified by the A2A runtime. */
export function federatedHome(
  env: FederatedHomeEnv, identity: Omit<HomeScope, 'audience'>, session: string, vault: JourneyOptions<string>['vault'], now: () => number = Date.now,
  consent?: (intent:HolderIntent) => Promise<string>, canceled?: AbortSignal,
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
      // The reader refuses when the published set advances between its two
      // head reads, which happens once after every issuance. The refusal is
      // right: it never mixes two sets. Ask for the same complete read once more.
      const result = await again(() => trust<{jwt:string} | VerifiedStatusPair>('status', { url }));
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
  // One line per action for the operator: fixed stage words and the
  // milliseconds since the action began. No address, code, handle or proof.
  const began = Date.now();
  const stages: [string, number][] = [];
  const mark: Mark = stage => { if (stages.length < 64) stages.push([stage, Date.now() - began]); };
  const timed = <A extends unknown[], R>(stage: string, run: (...args: A) => Promise<R>) => async (...args: A) => {
    mark(stage);
    try { return await run(...args); } finally { mark(stage + '_done'); }
  };
  const journey = createHomeCredentialJourney<HomeProof>({
    ...scope, now, sponsorship, issuers: journeyIssuers(issuerService, canceled, mark),
    vault: { read: timed('vault_read', vault.read), write: timed('vault_write', vault.write) },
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
      proof: timed('proof', async cmd => {
        const deadline = Date.now() + 110_000;
        if (cmd.subject !== scope.subject || cmd.estate !== scope.estate || cmd.origin !== scope.origin ||
            cmd.audience !== scope.audience) throw Error('credential_action_refused');
        const intent = consent && cmd.purpose === 'email.connect'
          ? issuerIntent(scope,cmd,{EmailVerified:emailIssuer(env.FEDERATED_CREDENTIALS_PROFILE)}) : undefined;
        const seen = new Set([session]);
        async function issue(signal?: AbortSignal, warm = false) {
          if (signal?.aborted) throw Error('credential_action_refused');
          // A hint only, started before consent and never awaited. Waiting for
          // it spent the approval's short lifetime before the issuer saw it.
          if (intent && warm) void prepareEmail();
          // Every call gets a live session check and its own one-use handle.
          // The holder draws the nonce and verifies current vault and custody.
          const approved = intent ? await consent!(structuredClone(intent)) : session;
          mark('consented');
          if (signal?.aborted || (intent && (!approved || seen.has(approved)))) throw Error('holder_proof_required');
          seen.add(approved);
          const { proof } = await holder<{ proof: string }>('proof', { session:approved, scope:cmd }, { signal });
          if (signal?.aborted || typeof proof !== 'string' || !proof || seen.has(proof)) throw Error('holder_proof_required');
          seen.add(proof);
          return proof;
        }
        const proof = await issue(canceled, true);
        const {operation, challenge} = cmd;
        if (intent && challenge && (operation === 'confirm' || operation === 'resume'))
          return { proof, renewal:{operation, challenge, deadline, next:issue} };
        return { proof };
      }),
      receipt: timed('receipt', async (jwt, expected) =>
        (await receipt<{verified: boolean}>('verify-receipt', { jwt, expected })).verified === true),
      verify: timed('verify', createHomeOfferVerifier({ ...readers, profiles, now })),
    },
  });
  return {
    async act(action: Parameters<typeof journey.act>[0]) {
      try {
        const view = await journey.act(action);
        return view.email === 'valid' ? { ...view, emailIssuerDid: profiles.EmailVerified.did } : view;
      } finally {
        mark('end');
        console.log(JSON.stringify({ journey:'email', stages }));
      }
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
