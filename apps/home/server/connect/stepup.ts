// POST /connect/stepup { googleToken, kind, aud, ...proof } → step a login-grade
// Google session UP to a custody-grade session for the SAME agent it's bound to.
//
// The target agent is taken from the verified Google AgentSession (googleToken.sub) —
// NOT from a client-supplied id — so a Google login can only ever step up into its ONE
// bound agent. The custody credential must prove it controls THAT agent on-chain:
//   - siwe-eoa: verify SIWE → recovered EOA must be isCustodian(agent, eoa)
//   - passkey:  isValidSignature(agent, challenge, blob) — the passkey is a custodian
// On success, mint a custody-grade AgentSession for the agent. If the credential is NOT
// a custodian of that agent → 403 (add it first from a custody session).
import { HomeAccountClient } from '../../src/lib/estate-account-client';
import { verify as verifySiwe, parseMessage } from '@agenticprimitives/connect-auth/siwe';
import { mintAgentSession, importJwks } from '@agenticprimitives/connect';
import { verifySession } from '../_lib/home-session';
import { addressOf } from '@agenticprimitives/identity-directory-adapters';
import type { CredentialPrincipal, Hex } from '@agenticprimitives/types';
import { getServer, json, resolveOrigin, ownIssuer, type FnContext } from '../_lib/server-broker';
import { withRecognition } from '../_lib/recognition';
import { CHAIN_ID, CONTRACTS, DEFAULT_RPC_URL } from '../../src/lib/chain';
import { signingCredential } from '../_lib/signing-credential';
import { withDemoMark } from '../_lib/demo-provenance';
import { createPublicClient, http } from 'viem';
import { verifySignatureClassified } from '@ap-home/shared/classified-signature';

export const onRequestPost = async ({ request, env }: FnContext): Promise<Response> => {
  const body = (await request.json().catch(() => null)) as
    | {
        googleToken?: string;
        kind?: 'siwe-eoa' | 'passkey';
        aud?: string;
        message?: string;
        signature?: string;
        credentialIdDigest?: string;
        challenge?: string;
      }
    | null;
  if (!body?.googleToken || !body.kind || !body.aud) {
    return json({ error: 'googleToken, kind, aud required' }, 400);
  }
  // SEC-024: gate iss through the Host allowlist.
  const iss = resolveOrigin(request, env);
  const { signer, jwks } = await getServer(env);

  // The target agent is bound to the verified Google session — not client-chosen.
  const keys = await importJwks(jwks);
  const g = await verifySession(body.googleToken, { keys, expectedIss: ownIssuer(request, env), expectedAud: body.aud }, env.AUTH_CODES);
  if (!g.ok) return json({ error: 'invalid Google session' }, 401);
  const agentId = g.session.sub;
  const agent = addressOf(agentId);

  const accounts = new HomeAccountClient({
    rpcUrl: (env.RPC_URL || DEFAULT_RPC_URL),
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
      return json({ error: 'this wallet is not a custodian of your workspace — add it first' }, 403);
    }
    principal = { kind: 'siwe-eoa', id: v.address, assurance: 'onchain-confirmed', role: 'custody-grade' };
  } else {
    if (!body.credentialIdDigest || !body.challenge || !body.signature) {
      return json({ error: 'credentialIdDigest, challenge, signature required' }, 400);
    }
    const cKey = `pkchallenge:${body.challenge}`;
    if (!(await env.AUTH_CODES.get(cKey))) return json({ error: 'unknown or expired challenge' }, 400);
    await env.AUTH_CODES.delete(cKey);
    // isValidSignature against the agent proves the passkey is a registered custodian of it.
    if (!(await verifySignatureClassified(createPublicClient({ transport: http(env.RPC_URL || DEFAULT_RPC_URL) }), { signer: agent, digest: body.challenge, signature: body.signature }))) {
      return json({ error: 'this passkey is not a custodian of your workspace — add it first' }, 403);
    }
    // The credential that SIGNED, from the signature, held to the agent on chain — never the supplied id (audit
    // 2026-12-02 CR-5 / H-15 review).
    const signed = await signingCredential(accounts, agent, body.challenge as Hex, body.signature as Hex);
    if (!signed) return json({ error: 'could not tell which credential of your workspace signed' }, 401);
    if (signed.kind === 'passkey' && signed.digest.toLowerCase() !== body.credentialIdDigest.toLowerCase()) {
      return json({ error: 'the passkey that signed is not the passkey named' }, 401);
    }
    principal = signed.kind === 'passkey'
      ? { kind: 'passkey', id: signed.digest, assurance: 'onchain-confirmed', role: 'custody-grade' }
      : { kind: 'siwe-eoa', id: signed.address, assurance: 'onchain-confirmed', role: 'custody-grade' };
  }
  principal = withDemoMark(env, principal); // spec 448 rule 3: a demo key's session says so

  const token = await mintAgentSession(
    { sub: agentId, principal, assurance: 'onchain-confirmed', aud: body.aud, iss, ttlSeconds: 3600 },
    signer,
  );
  return withRecognition(json({ status: 'issued', token }), { request, env }, { sub: agentId, principal, assurance: 'onchain-confirmed', ttlSeconds: 3600 });
};
