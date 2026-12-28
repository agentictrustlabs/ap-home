// POST /connect/email/verify — verify the emailed code, then one of three outcomes:
//   • Bearer session present  → LINK: record the email facet for that signed-in agent (add email as a
//     login method; same security model as the Google link path — a custody/login session authorizes it).
//   • email facet exists      → ISSUE a login-grade session (asserted; email is never custody-grade).
//   • no facet                → BOOTSTRAP (a new person home needs to be created; client onboards).
// The OTP record is keyed by SHA-256(email); the code is checked with bounded attempts (anti-brute-force).
import { proveSetup } from '../_lib/full-home';
import { openPrivateAgent, reservedAgentBarrier } from '../_lib/private-agent';
import { custodyChangeGuard } from '../_lib/custody-change';
import { privateChoice, privateMail, privateFailure, reservationState, privateFacetMatches, privateScope, type PrivateMail } from '../_lib/private-sign-in';
import { CHAIN_ID } from '../../src/lib/chain';
import { isHomeAgent } from '../../src/lib/home-locator';
import { HOME_SIGN_IN_TTL } from '../_lib/session-ttl';
import { getServer, resolveOrigin, ownIssuer, type FnContext } from '../_lib/server-broker';
import { mintAgentSession, importJwks } from '@agenticprimitives/connect';
import { verifySession } from '../_lib/home-session';
import { readEmailFacet, recordEmailFacet, recordEmailOwner, unlinkEmailFacet, emailHash, readRotation } from '../../src/lib/kv-indexer';
import { retiredFacet } from '../_lib/retired-facet';
import { cookieAttributes, withRecognition } from '../_lib/recognition';
import { resolveKmsAgent } from '../_lib/kms-resolve';
import { isSocialCustodyAud } from '../../src/lib/oidc-clients';
import { oidcFacetId } from '@agenticprimitives/connect-auth/google';
import type { CredentialPrincipal, CanonicalAgentId } from '@agenticprimitives/types';
import { admitOtpTry, clearOtpTries } from '../_lib/otp-attempts';
import { callerIp, countSignin, emailLimitResponse, signinBlock } from '../_lib/signin-limits';
import { keepMailboxConfirmation, keepMailboxReceipt, mailboxPins, pendingChallengeKey } from '../_lib/mailbox-challenge';
import { verifyMailboxReceipt } from '@ap-home/shared/mailbox-receipt';

// The (iss, sub) namespace for email-subject KMS custody. Email has no OIDC provider, so WE are the
// issuer authority: `iss = 'email'`, `sub = SHA-256(email)`. demo-a2a derives the per-subject custodian
// C_sub from exactly this pair (spec 235 §5, provider-neutral OIDC-subject custody) — the SAME mechanism
// Google uses, so the custody session is minted OIDC-shaped (`kind:'oidc'`, `id = 'email#<hash>'`).
const EMAIL_ISS = 'email';

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization' };
const json = (b: unknown, s = 200): Response =>
  new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json', ...cors } });

export const onRequestOptions = async (): Promise<Response> => new Response(null, { status: 204, headers: cors });

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MAX_ATTEMPTS = 5;

/** Resolve a signed-in session principal (person SA) from the Bearer, or null (anonymous verify). */
async function sessionAgent(request: Request, env: FnContext['env']): Promise<CanonicalAgentId | null> {
  const auth = request.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const { jwks } = await getServer(env);
  const keys = await importJwks(jwks);
  const v = await verifySession(token, { keys, expectedAud: env.DEMO_SSO_AUD ?? 'demo-sso', expectedIss: ownIssuer(request, env) }, env.AUTH_CODES);
  return v.ok ? (v.session.sub as CanonicalAgentId) : null;
}

export const onRequestPost = async ({ request, env }: FnContext): Promise<Response> => {
  // Existing-only return is a restriction. No field here can authenticate
  // the caller or select an account other than the one the OTP already opens.
  const reserved = privateChoice(request);
  if (reserved && (!privateScope({ request, env }) || !env.AUTH_CODES.compareAndSet)) return privateFailure();
  const returning = request.headers.get('x-home-return');
  if (returning !== null && (request.headers.has('authorization') ||
      returning !== 'existing' && !isHomeAgent(returning, CHAIN_ID))) return json({ error: 'invalid_return' }, 400);
  const body = (await request.json().catch(() => null)) as { email?: string; otp?: string } | null;
  const email = (body?.email ?? '').trim().toLowerCase();
  const otp = (body?.otp ?? '').trim();
  if (!EMAIL_RE.test(email) || !/^\d{6}$/.test(otp)) return json({ error: 'email + 6-digit code required' }, 400);

  const hash = await emailHash(email);
  const key = `emailotp:${hash}`;
  // Before anything is compared (signin-limits.ts): this caller's verify rate, and this address's WRONG codes across
  // every code it was sent. A new code no longer buys five fresh guesses once the address has used its allowance.
  const env_ = env as unknown as Record<string, unknown>;
  const ip = callerIp(request);
  const ipTry = await countSignin(env.AUTH_CODES, env_, 'verifyPerIpHour', ip);
  const block = await signinBlock(env.AUTH_CODES, env_, [
    ...(!ipTry.allowed ? [['verifyPerIpHour', ip] as const] : []),
    ['failPerAddressHour', hash], ['failPerAddressDay', hash],
  ]);
  if (block || !ipTry.allowed) {
    const refused = block ?? { name: 'verifyPerIpHour' as const, count: ipTry.count, max: ipTry.max };
    console.warn(`[signin] verify refused: ${refused.name}`);
    return emailLimitResponse(refused, cors);
  }

  // Spec 465 §6.3 rule 2: with the challenge service bound, the code is checked THERE and this server never holds it.
  // One mechanism or the other, by configuration; the KV code below is not a fallback for it.
  if (env.MAILBOX_CHALLENGE) return verifyByChallenge({ request, env }, email, otp, hash);

  const raw = await env.AUTH_CODES.get(key);
  if (!raw) return json({ error: 'code expired — request a new one' }, 400);
  const rec = JSON.parse(raw) as { code: string; aud: string; attempts: number; reserved?: PrivateMail; automatic?: PrivateMail };
  const mail = await privateMail({ request, env }, rec);
  if ((!mail && (reserved || Object.hasOwn(rec, 'reserved') || Object.hasOwn(rec, 'automatic'))) ||
      (mail && (!env.AUTH_CODES.incr || !env.AUTH_CODES.compareAndSet))) return privateFailure();

  // Audit H-05: count this try atomically BEFORE comparing; past the limit nothing is compared.
  // A spent code can only clear its own counter, even during a concurrent resend.
  const attemptsKey = mail ? key + ':' + mail.nonce : key;
  const admit = await admitOtpTry(env.AUTH_CODES, attemptsKey);
  if (mail && !admit) return privateFailure();
  if (admit && !admit.allowed) {
    if (mail) await env.AUTH_CODES.compareAndSet!(key, raw, null);
    else await env.AUTH_CODES.delete(key);
    return json({ error: 'too many attempts — request a new code' }, 429);
  }
  if (rec.code !== otp) {
    await countSignin(env.AUTH_CODES, env_, 'failPerAddressHour', hash);
    await countSignin(env.AUTH_CODES, env_, 'failPerAddressDay', hash);
    // The private branch uses the atomic counter only. Never resurrect a spent code.
    if (mail) {
      if (admit!.tries >= MAX_ATTEMPTS) {
        await env.AUTH_CODES.compareAndSet!(key, raw, null);
        return json({ error: 'too many attempts — request a new code' }, 429);
      }
      return json({ error: 'incorrect code' }, 400);
    }
    const attempts = (rec.attempts ?? 0) + 1;
    if (attempts >= MAX_ATTEMPTS) {
      await env.AUTH_CODES.delete(key);
      return json({ error: 'too many attempts — request a new code' }, 429);
    }
    await env.AUTH_CODES.put(key, JSON.stringify({ ...rec, attempts }), { expirationTtl: 600 });
    return json({ error: 'incorrect code' }, 400);
  }
  if (mail) {
    if (!await env.AUTH_CODES.compareAndSet?.(key, raw, null)) return privateFailure();
    await clearOtpTries(env.AUTH_CODES, attemptsKey);
    return reserved ? openReservedEmail({ request, env }, email, hash, mail)
      : openSession({ request, env }, email, hash, rec.aud, undefined, mail);
  }
  await env.AUTH_CODES.delete(key); // single-use — consumed on the first correct code
  await clearOtpTries(env.AUTH_CODES, key);
  return openSession({ request, env }, email, hash, rec.aud);
};

/** Asked once the agent is known and BEFORE anything is written. A Response refuses; null lets the session open. */
type Confirm = (agent: CanonicalAgentId | null, privateOnly?: boolean) => Promise<Response | null>;

/** Only the account derived for this verified address and current KMS rotation.
 * A linked device, old generation, malformed rotation or gate failure ends this choice. */
async function openReservedEmail(ctx: FnContext, email: string, hash: string, mail: PrivateMail, confirm?: Confirm, automatic?: { agentId: CanonicalAgentId; rotation: number }) {
  try {
    const { env } = ctx;
    const rotationKey = 'rotation:email#' + hash;
    const raw = await env.AUTH_CODES.get(rotationKey);
    if (raw !== null && !/^(0|[1-9][0-9]*)$/.test(raw)) return privateFailure();
    const rotation = raw === null ? 0 : Number(raw);
    if (!Number.isSafeInteger(rotation)) return privateFailure();
    if (automatic && automatic.rotation !== rotation) return privateFailure();
    const kms = automatic ? { ok: true, agentId: automatic.agentId } : await resolveKmsAgent(env, EMAIL_ISS, hash, rotation);
    const target = kms.ok && isHomeAgent(kms.agentId, CHAIN_ID) ? kms.agentId : null;
    const refused = await confirm?.(target, true);
    if (refused) return refused;
    if (!target || !await privateFacetMatches(env, 'email', hash, target) ||
        await env.AUTH_CODES.get(rotationKey) !== raw) return privateFailure();
    const { iss, aud, nonce } = mail;
    const login = { iss, aud, chainId: CHAIN_ID, agent: target.split(':')[2] as `0x${string}`,
      proof: { kind: 'email' as const, hash, rotation, nonce } };
    if (mail.setup) {
      if (automatic) return privateFailure();
      await proveSetup(ctx, login);
      if (await env.AUTH_CODES.get(rotationKey) !== raw || !await privateFacetMatches(env, 'email', hash, target)) return privateFailure();
      const { signer } = await getServer(env);
      await recordEmailFacet(env.AUTH_CODES, email, target);
      return await issueEmail(ctx, email, hash, target, true, rotation, iss, aud, signer, true);
    }
    return await openPrivateAgent(ctx, login, automatic ? 'automatic' : undefined);
  } catch { return privateFailure(); }
}


/**
 * What a correct code opens: a link for a signed-in person, a session, or the bootstrap answer.
 *
 * The KV path calls this after it compared the code, with no `confirm`. The challenge path has not compared
 * anything yet: its `confirm` asks the challenge service, naming the agent this function resolved, so the receipt
 * binds that agent. Everything before `confirm` only reads. Every write comes after it, in the order it always had.
 */
async function openSession({ request, env }: FnContext, email: string, hash: string, aud: string, confirm?: Confirm, automatic?: PrivateMail): Promise<Response> {
  // LINK: a signed-in user is adding email as a login method → record the facet for THEIR agent.
  const signedIn = await sessionAgent(request, env);
  if (signedIn) {
    const refused = await confirm?.(signedIn);
    if (refused) return refused;
    const blocked = await custodyChangeGuard(env, signedIn);
    if (blocked) return blocked;
    await recordEmailFacet(env.AUTH_CODES, email, signedIn);
    await recordEmailOwner(env.AUTH_CODES, email, signedIn);
    return json({ status: 'linked', via: 'email' });
  }

  // ── ANONYMOUS: ISSUE (known home) or BOOTSTRAP (create a KMS-custodied home). ──
  // Email is a login-grade credential, but — exactly like Google × KMS on the Personal Home (spec 235) — an
  // email with no home of its OWN gets a per-subject KMS-custodied home (iss='email', sub=SHA-256(email)).
  // The OTP we just verified is the authn; demo-a2a derives + holds C_sub (G-1, testnet-acceptable custody).
  // The email FACET stays login-grade/asserted (enroll still rejects `kind:'email'`); it's the KMS custodian
  // C_sub — not the email — that confers on-chain authority, so this is not "email as a custodian".
  const iss = resolveOrigin(request, env);
  if (automatic && request.headers.has('authorization')) return privateFailure();
  const custodyAud = env.DEMO_SSO_AUD ?? 'demo-sso';

  // Read beside the custody service's answer (Ring 0 spec 466): neither depends on the other, and both only read.
  const linked = readEmailFacet(env.AUTH_CODES, email); // a prior email-home OR a linked device home
  linked.catch(() => undefined); // met below
  // KMS custody is offered for the Personal-Home aud (+ socialCustody clients, spec 294); other auds stay
  // login-grade — their members onboard through the Personal Home.
  const custodyEligible = isSocialCustodyAud(aud, custodyAud);
  const rotation = await readRotation(env.AUTH_CODES, EMAIL_ISS, hash);
  let kms = custodyEligible
    ? await resolveKmsAgent(env, EMAIL_ISS, hash, rotation)
    : ({ ok: false, reason: 'aud not custody-eligible' } as const);
  let facet = await linked;
  // A transient resolve failure must NOT silently demote a returning custody-grade user to a
  // login-grade session — that session later 403s at demo-a2a's custody sign gate mid-connect
  // ("session principal is not oidc"), a far worse failure than asking for the code again.
  if (custodyEligible && !kms.ok) {
    kms = await resolveKmsAgent(env, EMAIL_ISS, hash, rotation); // one retry
    if (!kms.ok && facet) {
      console.error('[email-verify] KMS resolve failed for a custody-eligible subject with a facet — refusing to demote', { reason: kms.reason, facet });
      return json({ error: 'custody service temporarily unavailable — request a new code and try again' }, 503);
    }
  }

  // A facet that names another home is a LINK only while that home can still act on this estate. One recorded under
  // an earlier contract generation (the email's own home before the estate was re-chartered, most often) is history:
  // signing the person in to it gives them a home that refuses every approval. Unlink it and carry on as if the
  // address had no home, which opens its current KMS home below or sends the client to onboard.
  let staleFacet: CanonicalAgentId | null = null;
  if (facet && !(kms.ok && facet.toLowerCase() === kms.agentId.toLowerCase())) {
    const stale = await retiredFacet(env, facet);
    if (stale === 'unreadable') return json({ error: 'the network could not be read to open your Home — request a new code and try again' }, 503);
    if (stale) {
      staleFacet = facet;
      facet = null;
    }
  }

  // The agent this sign-in opens is decided. Nothing has been written yet.
  const opens: CanonicalAgentId | null = kms.ok && (!facet || facet.toLowerCase() === kms.agentId.toLowerCase()) ? kms.agentId : facet;
  const expected = request.headers.get('x-home-return');
  const mismatch = expected !== null && (!facet || !opens || opens.toLowerCase() !== facet.toLowerCase() ||
    expected !== 'existing' && expected !== opens.toLowerCase());
  const conflict = () => json({ error: 'Cannot confirm this agent here. Check your Home and email before trying again.' }, 409);
  const own = kms.ok && (!facet || facet.toLowerCase() === kms.agentId.toLowerCase());
  if (automatic && own && kms.ok) {
    // A private account intentionally has no ordinary login facet. Returning by
    // email or a signed locator can open it only when its reservation exists.
    const target = kms.agentId;
    const matches = isHomeAgent(target, CHAIN_ID) && (!expected || expected === 'existing' || expected === target);
    const refused = await confirm?.(matches ? target : null, true);
    if (refused) return refused;
    if (!matches) return expected ? conflict() : privateFailure();
    try {
      const state = await reservationState({ request, env }, automatic, target.split(':')[2]!);
      if (state !== 'deployed') {
        if (expected && state !== 'reserved') return conflict();
        return openReservedEmail({ request, env }, email, hash, automatic, undefined, { agentId: target, rotation });
      }
    } catch { return privateFailure(); }
  } else {
    // Consume a valid code before disclosing a mismatch. A broken custody
    // service must never turn a private login into a bootstrap instruction.
    const refused = await confirm?.(mismatch ? null : opens);
    if (refused) return refused;
    if (env.PRIVATE_AGENT_GATE !== undefined && custodyEligible && !kms.ok) return privateFailure();
  }
  if (mismatch) return conflict();

  if (env.PRIVATE_AGENT_GATE !== undefined && kms.ok && (!facet || facet.toLowerCase() === kms.agentId.toLowerCase())) {
    const blocked = await reservedAgentBarrier({ request, env }, kms.agentId);
    if (blocked) return blocked;
  }
  const { signer } = await getServer(env);
  if (staleFacet) {
    console.warn('[email-verify] facet names a home from an earlier contract generation — unlinking it', { facet: staleFacet });
    await unlinkEmailFacet(env.AUTH_CODES, email, staleFacet);
  }

  let agent: CanonicalAgentId;
  let custodyGrade: boolean;
  if (kms.ok && (!facet || facet.toLowerCase() === kms.agentId.toLowerCase())) {
    // The email's OWN KMS home — a fresh bootstrap OR a returning visit (the SA is deterministic; the client
    // deploys it on-chain via secureHomeNoName if it isn't yet). Refresh the facet (idempotent; tracks
    // rotation). Custody-grade: C_sub is a real on-chain custodian, re-verified by demo-a2a's gate.
    await recordEmailFacet(env.AUTH_CODES, email, kms.agentId);
    agent = kms.agentId;
    custodyGrade = true;
  } else if (facet) {
    // Email was LINKED to another home (e.g. a passkey home, via the Security card). Respect the link:
    // issue a login-grade session — email never confers custody OVER a device-secured home (ADR-0011).
    // Diagnosable demotion: this session CANNOT authorize a connect via the KMS signer (403 at the
    // custody gate) — the member signs such approvals with the home's real credential.
    console.warn('[email-verify] login-grade session (facet-linked home)', { facet, kmsOk: kms.ok, kmsAgent: kms.ok ? kms.agentId : null, reason: kms.ok ? 'facet != kms home' : (kms as { reason?: string }).reason });
    agent = facet;
    custodyGrade = false;
  } else {
    // No home + custody ineligible/unreachable → the client onboards with a passkey/Google first.
    return json({ status: 'bootstrap', via: 'email', email });
  }

  return issueEmail({ request, env }, email, hash, agent, custodyGrade, rotation, iss, custodyGrade ? custodyAud : aud, signer);
}

async function issueEmail({ request, env }: FnContext, email: string, hash: string, agent: CanonicalAgentId,
    custodyGrade: boolean, rotation: number, iss: string, aud: string,
    signer: Awaited<ReturnType<typeof getServer>>['signer'], setup = false) {
  await recordEmailOwner(env.AUTH_CODES, email, agent);

  const sessionPrincipal: CredentialPrincipal = custodyGrade
    // Custody sessions are OIDC-subject-shaped (`kind:'oidc'`, id='email#<hash>') so demo-a2a's provider-
    // neutral custody gate re-derives C_sub — the email origin stays visible in the subject `iss`.
    ? { kind: 'oidc', id: oidcFacetId(EMAIL_ISS, hash), assurance: 'onchain-confirmed', role: 'custody-grade' }
    : { kind: 'email', id: hash, assurance: 'asserted', role: 'login-grade' };
  const token = await mintAgentSession(
    {
      sub: agent,
      principal: sessionPrincipal,
      // Custody-grade = home-level authority → the home/custody aud demo-a2a's `/custody` gate verifies,
      // carrying the rotation so it derives the matching per-subject key (spec 235 §5b). Login-grade stays
      // bound to the requesting aud.
      assurance: custodyGrade ? 'onchain-confirmed' : 'asserted',
      aud,
      iss,
      ttlSeconds: HOME_SIGN_IN_TTL,
      ...(custodyGrade ? { rotation } : {}),
    },
    signer,
  );
  // `custody:true` tells the client to secure the home on-chain (secureHomeNoName) before proceeding — a
  // fresh KMS home isn't deployed until then. For a linked device home it's already secured.
  const response = setup ? Response.json({ status:'issued', token, via:'email', custody:true, agent:agent.split(':')[2], setup:true },
    { headers:{'cache-control':'no-store'} }) : json({ status: 'issued', token, via: 'email', custody: custodyGrade });
  return withRecognition(response, { request, env }, { sub: agent, principal: sessionPrincipal, assurance: custodyGrade ? 'onchain-confirmed' : 'asserted', ttlSeconds: HOME_SIGN_IN_TTL });
}

/**
 * The challenge path (spec 465 §6.3 rule 2). The agent is resolved first, the challenge service checks the code for
 * that agent, the receipt is verified against this Home's pins, and only then is a session minted. Any failure of the
 * service or of the receipt refuses the sign-in. The receipt is kept server-side for the issuance request.
 */
async function verifyByChallenge(ctx: FnContext, email: string, otp: string, hash: string): Promise<Response> {
  const { env } = ctx;
  const env_ = env as unknown as Record<string, unknown>;
  const challenge = env.MAILBOX_CHALLENGE!;
  const unavailable = () => json({ error: 'sign-in by email is not available right now — request a new code and try again' }, 503);
  const pins = mailboxPins(env);
  if (!pins) {
    console.error('[signin] mailbox challenge is bound but its receipt pins are not set');
    return unavailable();
  }
  const pending = pendingChallengeKey(hash);
  const raw = await env.AUTH_CODES.get(pending);
  if (!raw) return json({ error: 'code expired — request a new one' }, 400);
  let intent: { aud?: unknown; reserved?: PrivateMail; automatic?: PrivateMail };
  try { intent = JSON.parse(raw); } catch { return unavailable(); }
  if (typeof intent?.aud !== 'string' || !intent.aud) return unavailable();
  const reserved = privateChoice(ctx.request);
  const mail = await privateMail(ctx, intent);
  if (!mail && (reserved || Object.hasOwn(intent, 'reserved') || Object.hasOwn(intent, 'automatic'))) return privateFailure();

  let confirmed: { address: string; confirmation: string; checkedAt: number } | null = null;
  const receipt: { save?: () => Promise<void> } = {};
  const confirm: Confirm = async (agent, privateOnly) => {
    const result = await challenge.check({ address: email, code: otp, agent, audience: pins.audience }).catch(() => null);
    if (!result) {
      console.error('[signin] mailbox challenge did not answer');
      return unavailable();
    }
    if (!result.ok) {
      if (result.reason === 'wrong_code' || result.reason === 'too_many_tries') {
        await countSignin(env.AUTH_CODES, env_, 'failPerAddressHour', hash);
        await countSignin(env.AUTH_CODES, env_, 'failPerAddressDay', hash);
        if (result.reason === 'wrong_code') return json({ error: 'incorrect code' }, 400);
        await env.AUTH_CODES.delete(pending);
        return json({ error: 'too many attempts — request a new code' }, 429);
      }
      if (result.reason === 'no_challenge' || result.reason === 'expired') {
        await env.AUTH_CODES.delete(pending);
        return json({ error: 'code expired — request a new one' }, 400);
      }
      console.error(`[signin] mailbox challenge refused: ${result.reason}`);
      return unavailable();
    }
    if (mail) {
      if (!await env.AUTH_CODES.compareAndSet?.(pending, raw, null)) return privateFailure();
    } else await env.AUTH_CODES.delete(pending); // the code is spent at the service; this is single use here too
    // No Home yet: the code is confirmed and nothing was signed. The handle is kept server-side and bound when the
    // agent exists (recognition.ts); the client goes on to onboard.
    if (agent === null) {
      if (result.receipt !== null) return unavailable();
      confirmed = { address: email, confirmation: result.confirmation, checkedAt: result.checkedAt };
      return null;
    }
    if (result.receipt === null) {
      console.error('[signin] mailbox challenge confirmed the code and returned no receipt');
      return unavailable();
    }
    const verdict = await verifyMailboxReceipt(result.receipt, { ...pins, agent, now: Math.floor(Date.now() / 1000) });
    if (!verdict.ok) {
      console.error(`[signin] mailbox receipt refused: ${verdict.reason}`);
      return unavailable();
    }
    if (privateOnly) {
      const jws = result.receipt;
      receipt.save = () => keepMailboxReceipt(env.AUTH_CODES, verdict.receipt, jws);
    } else await keepMailboxReceipt(env.AUTH_CODES, verdict.receipt, result.receipt);
    return null;
  };
  const answer = reserved && mail ? await openReservedEmail(ctx, email, hash, mail, confirm)
    : await openSession(ctx, email, hash, intent.aud, confirm, mail ?? undefined);
  // Only a full Home session can keep the receipt for issuance after deployment.
  if (receipt.save && answer.ok && (await answer.clone().json() as { status?: string }).status === 'issued')
    await receipt.save();
  const waiting = confirmed as { address: string; confirmation: string; checkedAt: number } | null;
  if (!waiting || !answer.ok) return answer;
  // Best-effort: without it the person onboards and simply has no receipt from this code.
  return keepMailboxConfirmation(answer, env.AUTH_CODES, waiting, (maxAge) => cookieAttributes(ctx.request, env, maxAge))
    .catch(() => answer);
}
