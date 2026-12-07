// POST /connect/with-name { name, kind, aud, ...proof } → connect to the agent that
// OWNS the given agent-service name, by proving control with a custody credential.
//
// The agent is the on-chain owner of `<name>` (resolveName) — server-resolved, not
// client-supplied. The credential must control that agent on-chain (siwe →
// isCustodian; passkey → isValidSignature). The agent NAME is the stable identity;
// any custodian credential proves it. On success → custody-grade session for the agent.
import { HOME_SIGN_IN_TTL } from '../_lib/session-ttl';
import { verify as verifySiwe, parseMessage } from '@agenticprimitives/connect-auth/siwe';
import { mintAgentSession } from '@agenticprimitives/connect';
import { AgentAccountClient } from '@agenticprimitives/agent-account';
import { AgentNamingClient } from '@agenticprimitives/agent-naming';
import { toCanonicalAgentId } from '@agenticprimitives/identity-directory-adapters';
import type { CredentialPrincipal, Hex } from '@agenticprimitives/types';
import { BaseError, ContractFunctionRevertedError, createPublicClient, http, type Address } from 'viem';

/** Did this read REVERT (the contract answered) rather than fail to be read? */
const isRevert = (e: unknown): boolean => e instanceof BaseError && !!e.walk((c) => c instanceof ContractFunctionRevertedError);
import { verifySignatureClassified } from '@ap-home/shared/classified-signature';
import { getServer, json, resolveOrigin, type FnContext } from '../_lib/server-broker';
import { withRecognition } from '../_lib/recognition';
import { recordCredentialFacet } from '../../src/lib/kv-indexer';
import { CHAIN_ID, CONTRACTS, DEFAULT_RPC_URL } from '../../src/lib/chain';
import { qualifiedAgentName as fullName } from '../../src/lib/domain';
import { signingCredential } from '../_lib/signing-credential';
import { withDemoMark } from '../_lib/demo-provenance';



const onRequestPostImpl = async ({ request, env }: FnContext): Promise<Response> => {
  const body = (await request.json().catch(() => null)) as
    | {
        name?: string;
        kind?: 'siwe-eoa' | 'passkey';
        aud?: string;
        message?: string;
        signature?: string;
        credentialIdDigest?: string;
        challenge?: string;
      }
    | null;
  if (!body?.name || !body.kind || !body.aud) return json({ error: 'name, kind, aud required' }, 400);
  // SEC-024: gate iss through the Host allowlist.
  const iss = resolveOrigin(request, env);
  const rpcUrl = (env.RPC_URL || DEFAULT_RPC_URL);

  // Resolve the name → its owning agent (on-chain; server-authoritative).
  const name = fullName(body.name);
  const naming = new AgentNamingClient({
    rpcUrl,
    chainId: CHAIN_ID,
    registry: CONTRACTS.agentNameRegistry,
    universalResolver: CONTRACTS.agentNameUniversalResolver,
  });
  const agent = await naming.resolveName(name);
  if (!agent) return json({ error: `no workspace named "${name}"` }, 404);

  const accounts = new AgentAccountClient({
    rpcUrl,
    chainId: CHAIN_ID,
    entryPoint: CONTRACTS.entryPoint,
    factory: CONTRACTS.agentAccountFactory,
  });

  let principal: CredentialPrincipal;
  if (body.kind === 'siwe-eoa') {
    if (!body.message || !body.signature) return json({ error: 'message + signature required' }, 400);
    let nonce: string;
    try {
      nonce = parseMessage(body.message).nonce;
    } catch {
      return json({ error: 'malformed SIWE message' }, 400);
    }
    const nKey = `nonce:${nonce}`;
    if (!(await env.AUTH_CODES.get(nKey))) return json({ error: 'unknown or expired nonce' }, 400);
    await env.AUTH_CODES.delete(nKey);
    const v = verifySiwe(body.message, body.signature as Hex, { allowedDomains: [new URL(request.url).host], expectedNonce: nonce });
    if (!v.ok) return json({ error: `SIWE verify failed: ${v.reason}` }, 401);
    if (!(await accounts.isCustodian(agent, v.address))) {
      return json({ error: `that wallet is not a custodian of ${name}` }, 403);
    }
    principal = { kind: 'siwe-eoa', id: v.address, assurance: 'onchain-confirmed', role: 'custody-grade' };
  } else {
    if (!body.credentialIdDigest || !body.challenge || !body.signature) {
      return json({ error: 'credentialIdDigest, challenge, signature required' }, 400);
    }
    const cKey = `pkchallenge:${body.challenge}`;
    if (!(await env.AUTH_CODES.get(cKey))) return json({ error: 'unknown or expired challenge' }, 400);
    await env.AUTH_CODES.delete(cKey);
    // The account's class is asked FIRST, once (spec 448 §0: the product's one signature read). A chain that cannot be
    // read — the code read, or the ERC-1271 read behind the classified verifier — is 503, never a 403: this is not a
    // decision about the member (ADR-0013: an unavailable answer is not a negative one).
    const pc = createPublicClient({ transport: http(rpcUrl) });
    let chainError: string | null = null;
    let valid = false;
    try {
      const code = await pc.getCode({ address: agent as Address });
      const once = {
        getCode: async () => code,
        // A REVERT is the account answering "no" (a malformed or foreign signature): a decision, so 403 below. Only a
        // read that did not reach an answer (transport, timeout, RPC error) is the chain being unavailable.
        readContract: async (a: never) => { try { return await pc.readContract(a); } catch (e) { if (!isRevert(e)) chainError = e instanceof Error ? e.message : String(e); throw e; } },
      };
      valid = await verifySignatureClassified(once, { signer: agent, digest: body.challenge, signature: body.signature }, { usv: CONTRACTS.universalSignatureValidator });
    } catch (e) {
      if (!isRevert(e)) chainError = chainError ?? (e instanceof Error ? e.message : String(e));
    }
    if (chainError) {
      return json(
        { error: 'could not check that passkey against the network right now', detail: `chain read failed: ${chainError}. Nothing is wrong with your passkey — try again in a moment.` },
        503,
      );
    }
    const verdict = { valid };
    if (!verdict.valid) {
      // AUTHORIZATION IS THE LINE ABOVE and nothing below changes it — these reads only choose the
      // sentence. `isValidSignature` returning false covered three unrelated situations under one
      // message ("that passkey is not a custodian"), which reads as "your passkey is wrong" even when
      // the credential is simply one this account never registered — the common case after a create
      // whose add-userOp did not land, since the discoverable picker offers it anyway (2026-09-01).
      // The digest is CLIENT-SUPPLIED and is used here for wording only, never to grant.
      const [registered, count] = await Promise.all([
        body.credentialIdDigest ? accounts.hasPasskey(agent, body.credentialIdDigest as Hex) : Promise.resolve(null),
        accounts.passkeyCount(agent),
      ]);
      const detail =
        registered === false
          ? `The passkey you used is not one of the ${count ?? 'registered'} registered on ${name}. It exists on this device but was never added to the account — sign in with the credential that opened this home (email, phone or wallet), then add this passkey from Settings.`
          : `The signature was rejected on chain. If your device skipped its PIN or biometric check, use a phone passkey instead.`;
      return json({ error: `that passkey is not a custodian of ${name}`, detail }, 403);
    }
    // The session names the credential that SIGNED — read from the verified signature and held to the account on chain
    // — never the `credentialIdDigest` the request supplied beside it (audit 2026-12-02 CR-5 / H-15 review). An ECDSA
    // signature made by a custodian EOA is a wallet credential, and the session says so.
    const signed = await signingCredential(accounts, agent, body.challenge as Hex, body.signature as Hex);
    if (!signed) return json({ error: `could not tell which credential of ${name} signed` }, 401);
    if (signed.kind === 'passkey' && signed.digest.toLowerCase() !== body.credentialIdDigest.toLowerCase()) {
      return json({ error: 'the passkey that signed is not the passkey named' }, 401);
    }
    principal = signed.kind === 'passkey'
      ? { kind: 'passkey', id: signed.digest, assurance: 'onchain-confirmed', role: 'custody-grade' }
      : { kind: 'siwe-eoa', id: signed.address, assurance: 'onchain-confirmed', role: 'custody-grade' };
  }
  // A demo persona's key authenticates like any wallet; the session says it was a demo key (spec 448 rule 3).
  const marked = withDemoMark(env, principal);
  const ttlSeconds = marked.madeBy ? 3600 : HOME_SIGN_IN_TTL;

  const sub = toCanonicalAgentId(CHAIN_ID, agent);
  const { signer } = await getServer(env);
  const token = await mintAgentSession(
    { sub, principal: marked, assurance: 'onchain-confirmed', aud: body.aud, iss, ttlSeconds },
    signer,
  );
  await recordCredentialFacet(env.AUTH_CODES, marked, sub);
  return withRecognition(json({ status: 'issued', token, name }), { request, env }, { sub, principal: marked, assurance: 'onchain-confirmed', ttlSeconds });
};

export const onRequestPost = async (ctx: FnContext): Promise<Response> => {
  try {
    return await onRequestPostImpl(ctx);
  } catch (e) {
    // An unhandled throw here (an RPC read on env.RPC_URL, the broker signer, etc.) would otherwise
    // return an EMPTY 500 that breaks the client's response.json(). Surface it as JSON instead.
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[with-name] 500:', msg, e instanceof Error ? e.stack : '');
    return json({ error: `connect failed: ${msg}` }, 500);
  }
};
