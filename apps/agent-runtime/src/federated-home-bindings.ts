import { issuerIntent, type HolderIntent } from './federated-holder.js';
import { emailIssuer } from './holder-email-policy.js';
import { privateCredentialJson } from './private-credential-service';
import { credentialDigestOf } from '@agenticprimitives/verifiable-credentials';
// Cloudflare private service bindings only. No HTTP fallback, browser-provided
// roots, bearer passthrough to issuers, or credential sent to the sponsor.
import {
  createHomeCredentialJourney, type HomeScope, type JourneyOptions,
  type PrivateIssuers, type ProtectedNaming, type Enrolled, type Membership, type NameEnrolments,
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
  /** The naming station (ap-federation spec 464): its private holder and its
   * issuer. Both or neither. Each is a different service from every one above. */
  FEDERATED_NAME_HOLDER?: Service;
  FEDERATED_NAME_ISSUERS?: Service;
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

export function privateIssuers<Proof>(service: Service | undefined): PrivateIssuers<Proof> {
  const post = privatePost(service, 'issuers');
  return {
    send: proof => post('send', { proof }),
    confirm: (proof, challenge, code) => post('confirm', { proof, challenge, code }),
    resume: (proof, challenge) => post('resume', { proof, challenge }),
    registered: (proof, operationId) => post('registered', { proof, operationId }),
    member: proof => post('member', { proof }),
    offer: (proof, offerRef) => post('offer', { proof, offerRef }),
    receipt: async (proof, receiptRef) => (await post<{receipt: string}>('receipt', { proof, receiptRef })).receipt,
  };
}

// One closure per original proof. No challenge, proof or handle is retained
// on the service, or shared with a concurrent action on this Home.
type HomeProof = {
  proof: string;
  /** Which issuer this proof was made for. A proof goes to no other. */
  station?: 'names';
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

function journeyIssuers(service: Service | undefined, canceled?: AbortSignal, mark: Mark = () => {}, nameService?: Service): PrivateIssuers<HomeProof> {
  const direct = privateIssuers<string>(service);
  const names = nameService && privateIssuers<string>(nameService);
  const forProof = (p: HomeProof) => {
    if (p.station !== 'names') return direct;
    if (!names) throw Error('credential_action_refused');
    return names;
  };
  const email = (p: HomeProof) => { if (p.station) throw Error('credential_action_refused'); return p; };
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
        if (!service) throw Error('credential_action_refused');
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
    send: p => direct.send(email(p).proof),
    confirm: (p, challenge, code) => finish('confirm', email(p), challenge, code),
    resume: (p, challenge) => finish('resume', email(p), challenge),
    registered: (p, id) => forProof(p).registered(p.proof, id),
    // Only the naming station issues the member type. There is no other route.
    member: p => { if (p.station !== 'names') throw Error('credential_action_refused'); return forProof(p).member(p.proof); },
    offer: (p, ref) => forProof(p).offer(p.proof, ref),
    receipt: (p, ref) => direct.receipt(email(p).proof, ref),
  };
}

/** Called with only the exact custody-grade Home identity verified by the A2A runtime. */
export function federatedHome(
  env: FederatedHomeEnv, identity: Omit<HomeScope, 'audience'>, session: string, vault: JourneyOptions<string>['vault'], now: () => number = Date.now,
  consent?: (intent:HolderIntent, enrolled?:Enrolled | Membership) => Promise<string>, canceled?: AbortSignal,
) {
  if (!env.FEDERATED_CREDENTIALS_PROFILE || !env.FEDERATED_TRUST) throw new Error('incomplete_credential_bindings');
  const { audience, profiles } = JSON.parse(env.FEDERATED_CREDENTIALS_PROFILE) as Profile;
  // An estate may verify email locally while enrolling only existing Commons registrations.
  const namesOnly = profiles && Object.keys(profiles).join() === 'NameRegistered' && !!profiles.NameRegistered;
  if (namesOnly) {
    if (!env.FEDERATED_NAME_HOLDER || !env.FEDERATED_NAME_ISSUERS || env.FEDERATED_ISSUERS ||
        env.FEDERATED_RECEIPTS || env.FEDERATED_HOLDER || env.FEDERATED_SPONSOR || env.FEDERATED_PROTECTED_NAMING === 'true')
      throw new Error('incomplete_name_bindings');
  } else {
    if (!env.FEDERATED_ISSUERS || !env.FEDERATED_RECEIPTS || !env.FEDERATED_HOLDER ||
        env.FEDERATED_RECEIPTS === env.FEDERATED_ISSUERS) throw new Error('incomplete_credential_bindings');
    if (!profiles?.EmailVerified || (env.FEDERATED_PROTECTED_NAMING === 'true' && !profiles.NameRegistered))
      throw new Error('incomplete_issuer_profiles');
  }
  const scope = { ...identity, audience };
  const nameHolderService = env.FEDERATED_NAME_HOLDER, nameIssuerService = env.FEDERATED_NAME_ISSUERS;
  const email = [env.FEDERATED_HOLDER, env.FEDERATED_ISSUERS, env.FEDERATED_RECEIPTS, env.FEDERATED_TRUST, env.FEDERATED_SPONSOR];
  if (!nameHolderService !== !nameIssuerService || (nameHolderService && (nameHolderService === nameIssuerService ||
      !profiles.NameRegistered || !consent || email.includes(nameHolderService) || email.includes(nameIssuerService))))
    throw new Error('incomplete_name_bindings');
  // A name proof is made only by the naming holder, under a consent the person
  // opened for that exact intent. There is no session fallback on this path.
  let enrolments: NameEnrolments<HomeProof> | undefined;
  if (nameHolderService && nameIssuerService) {
    enrolments = {
      digest: credentialDigestOf,
      async locate(name, scope, standBy) {
        // Public coordinates of a public registration. No session or proof.
        const res = await nameIssuerService.fetch(new Request('https://issuers.internal/locate-name', {
          method:'POST', redirect:'manual', signal:canceled, headers:{'content-type':'application/json'},
          body:JSON.stringify({name, subject:scope.subject, ...(standBy ? {standBy:true} : {})}),
        }));
        if (res.status === 404) { await res.body?.cancel(); return null; }
        if (res.status !== 200 || res.redirected) throw Error('credential_service_refused');
        const found = await privateCredentialJson(res, 4096) as {state?:unknown; registration?:unknown};
        if (Object.keys(found).sort().join(' ') !== 'registration state' || found.state !== 'located') throw Error('credential_service_refused');
        return found.registration;
      },
      async enrol(p, registration) {
        if (p.station !== 'names') throw Error('credential_action_refused');
        const res = await nameIssuerService.fetch(new Request('https://issuers.internal/enrol-name', {
          method:'POST', redirect:'manual', signal:canceled, headers:{'content-type':'application/json'},
          body:JSON.stringify({proof:p.proof, registration}),
        }));
        // The issuer answers 403 with a body for a considered refusal.
        if ((res.status !== 200 && res.status !== 403) || res.redirected) throw Error('credential_service_refused');
        const out = await privateCredentialJson(res, 1024) as {state?:unknown};
        if (res.status === 200 ? out.state !== 'enrolled' : out.state !== 'refused') throw Error('credential_service_refused');
        return {state:out.state as 'enrolled' | 'refused'};
      },
    };
  }
  // The member type is the naming issuer's second type (spec 465 §4): the same
  // account, DID, key and status lists under its own definition. Absent from
  // the profile, it is simply not offered and nothing else changes.
  const memberProfile = profiles.EstateMember, nameProfile = profiles.NameRegistered;
  if (memberProfile && (!nameHolderService || !nameIssuerService || !consent || !nameProfile ||
      (['account', 'did', 'keyId', 'revocationList', 'suspensionList'] as const).some(k =>
        typeof memberProfile[k] !== 'string' || memberProfile[k] !== nameProfile[k]) ||
      memberProfile.publicKeyJwk?.x !== nameProfile.publicKeyJwk?.x || memberProfile.publicKeyJwk?.y !== nameProfile.publicKeyJwk?.y ||
      memberProfile.typeId === nameProfile.typeId || memberProfile.typeId === profiles.EmailVerified?.typeId))
    throw new Error('incomplete_member_bindings');
  const members = memberProfile ? { digest: credentialDigestOf } : undefined;
  const nameHolder = privatePost(nameHolderService, 'holder');
  const holder = privatePost(env.FEDERATED_HOLDER, 'holder');
  const issuerService = env.FEDERATED_ISSUERS;
  async function prepareEmail() {
    if (!issuerService) return;
    // Only the estate's public audience. No session, mailbox, or proof.
    // This hint confers no authority. Older issuers can ignore the request.
    try {
      const response = await issuerService.fetch(new Request('https://issuers.internal/prepare-email', {
        method:'POST', redirect:'manual', headers:{'x-ap-audience':audience},
      }));
      await response.body?.cancel();
    } catch { /* Actual issuance always requires an independent live check. */ }
  }
  async function prepareName() {
    // The same hint to the naming issuer (Ring 0 spec 466 L40): its public trust decision is read while the person
    // chooses a name. The estate's public audience only: no name, no session, no proof.
    if (!enrolments) return;
    try {
      const response = await nameIssuerService!.fetch(new Request('https://issuers.internal/prepare-name', {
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
    ...scope, now, sponsorship, enrolments, members, issuers: journeyIssuers(issuerService, canceled, mark, nameIssuerService),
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
      proof: timed('proof', async (cmd, enrolled) => {
        const deadline = Date.now() + 110_000;
        if (cmd.subject !== scope.subject || cmd.estate !== scope.estate || cmd.origin !== scope.origin ||
            cmd.audience !== scope.audience) throw Error('credential_action_refused');
        if (cmd.purpose === 'estate.member' && !(enrolled && members && !('name' in enrolled))) throw Error('credential_action_refused');
        if (enrolled) {
          // One consent, one handle, one proof. Nothing here is reused.
          const member = !('name' in enrolled);
          const issuer = (member ? memberProfile : profiles.NameRegistered)?.account.split(':')[2];
          if (!consent || !issuer || cmd.operationId !== enrolled.operationId ||
              (member ? !members || cmd.purpose !== 'estate.member' : !enrolments || cmd.purpose !== 'name.register'))
            throw Error('credential_action_refused');
          // Each purpose names only its own issuer entry, so neither command can be read as the other.
          const intent = issuerIntent(scope, cmd, {
            ...(member ? {EstateMember:issuer} : {NameRegistered:issuer})});
          const approved = await consent(structuredClone(intent), structuredClone(enrolled));
          if (canceled?.aborted || typeof approved !== 'string' || !approved || approved === session) throw Error('holder_proof_required');
          const { proof } = await nameHolder<{ proof: string }>('proof', { session:approved, scope:cmd }, { signal:canceled });
          if (canceled?.aborted || typeof proof !== 'string' || !proof || proof === approved) throw Error('holder_proof_required');
          return { proof, station:'names' };
        }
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
    /** Asks the email issuer to make its public trust decision current. A hint
     * with the estate's public audience only. It confers nothing, and the send
     * that may follow runs every check itself. */
    warm: prepareEmail,
    /** The same for the naming issuer. Nothing where this Home enrols no owned name. */
    warmName: prepareName,
    exportHeld: journey.exportHeld,
    async act(action: Parameters<typeof journey.act>[0]) {
      try {
        if (namesOnly && action.action !== 'status' && action.action !== 'enrol' &&
            !((action.action === 'accept' || action.action === 'decline') && action.type === 'NameRegistered'))
          throw Error('credential_action_refused');
        const view = await journey.act(action);
        return profiles.EmailVerified && view.email === 'valid' ? { ...view, emailIssuerDid: profiles.EmailVerified.did } : view;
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
