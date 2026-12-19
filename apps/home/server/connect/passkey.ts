// POST /connect/passkey { credentialIdDigest, pubKeyX, pubKeyY, challenge, signature, aud }
// → resolve the passkey to its DETERMINISTIC SA on-chain + verify proof-of-possession,
// then issue an AgentSession (or signal bootstrap).
//
// Like /connect/siwe, resolution is deterministic: the SA address is the CREATE2 of
// `{ custodians:[], passkey:{credentialIdDigest,x,y}, salt:0 }` (the spec demo-a2a's
// passkey-direct deploy uses). Confirm on-chain (isDeployed + hasPasskey, with a short
// poll for post-deploy RPC lag), prove possession (isValidSignature over the single-use
// challenge), then RECONNECT (mint a custody-grade session + record the facet). If the
// SA doesn't exist yet → bootstrap. No KV facet needed — so an SA created in any flow is
// recognized, and a freshly-deployed one isn't re-deployed (no AA25).
import { HOME_SIGN_IN_TTL } from '../_lib/session-ttl';
import { mintAgentSession } from '@agenticprimitives/connect';
import { AgentAccountClient } from '@agenticprimitives/agent-account';
import { toCanonicalAgentId } from '@agenticprimitives/identity-directory-adapters';
import type { Address, CredentialPrincipal, Hex } from '@agenticprimitives/types';
import { getServer, json, resolveOrigin, type FnContext } from '../_lib/server-broker';
import { withRecognition } from '../_lib/recognition';
import { recordCredentialFacet, readCredentialFacet, listCredentialAgents } from '../../src/lib/kv-indexer';
import { CHAIN_ID, CONTRACTS, DEFAULT_RPC_URL } from '../../src/lib/chain';
import { candidateCredentials } from '../_lib/signing-credential';
import { createPublicClient, http } from 'viem';
import { verifySignatureClassified } from '@ap-home/shared/classified-signature';

/** Poll isDeployed a few times to ride out Base Sepolia's post-deploy RPC lag. */
async function isDeployedSoon(accounts: AgentAccountClient, sa: Address): Promise<boolean> {
  for (let i = 0; i < 6; i++) {
    if (await accounts.isDeployed(sa)) return true;
    if (i < 5) await new Promise((r) => setTimeout(r, 2500));
  }
  return false;
}

export const onRequestPost = async ({ request, env }: FnContext): Promise<Response> => {
  const body = (await request.json().catch(() => null)) as
    | { credentialIdDigest?: string; pubKeyX?: string; pubKeyY?: string; challenge?: string; signature?: string; aud?: string; linkedOnly?: boolean }
    | null;
  if (!body || typeof body.credentialIdDigest !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(body.credentialIdDigest) ||
      typeof body.challenge !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(body.challenge) ||
      typeof body.signature !== 'string' || !body.signature || typeof body.aud !== 'string' || !body.aud ||
      (body.linkedOnly !== undefined && typeof body.linkedOnly !== 'boolean') ||
      (body.linkedOnly ? body.aud !== (env.DEMO_SSO_AUD ?? 'demo-sso') : !body.pubKeyX || !body.pubKeyY)) {
    return json({ error: 'invalid passkey sign-in request' }, 400);
  }
  // SEC-024: gate iss through the Host allowlist (closes the gap SEC-006 left on the
  // Connect-auth code path; the broker must NEVER sign sessions with a foreign Host).
  const iss = resolveOrigin(request, env);

  // Single-use challenge.
  const key = `pkchallenge:${body.challenge}`;
  if (!(await env.AUTH_CODES.get(key))) return json({ error: 'unknown or expired challenge' }, 400);
  await env.AUTH_CODES.delete(key);

  const principal: CredentialPrincipal = {
    kind: 'passkey',
    id: body.credentialIdDigest,
    assurance: 'onchain-confirmed',
    role: 'custody-grade',
  };

  const accounts = new AgentAccountClient({
    rpcUrl: (env.RPC_URL || DEFAULT_RPC_URL),
    chainId: CHAIN_ID,
    entryPoint: CONTRACTS.entryPoint,
    factory: CONTRACTS.agentAccountFactory,
  });

  // Resolve the home this passkey opens. Two cases:
  //   (a) passkey-DIRECT home — SA = f(passkey pubkey) (ADR-0010), self-indexing → derive.
  //   (b) SECONDARY passkey — added as a custodian to a KMS/social home (phone/email/google) whose SA is
  //       NOT derived from the passkey. That mapping lives in the credential facet (recorded on add via
  //       /connect/passkey/link). Check it FIRST; only derive when there's no facet.
  // The facet is only a CANDIDATE — the on-chain `hasPasskey` + ERC-1271 proof-of-possession below are the
  // real gate (a stale link cannot bootstrap), so this is not a weaker-mechanism
  // fallback (ADR-0013): authority is always the on-chain check, regardless of how `sa` was found.
  let sa: Address;
  // A fresh device has no cached public key. Never derive an address or
  // choose the first of several possible accounts during a backup login.
  const refused = () => json({ error: 'This passkey could not open a linked Home.' }, 401);
  const candidates = body.linkedOnly
    ? await listCredentialAgents(env.AUTH_CODES, 'passkey', body.credentialIdDigest)
    : undefined;
  if (candidates && candidates.length !== 1) return refused();
  const linked = candidates ? candidates[0] : await readCredentialFacet(env.AUTH_CODES, 'passkey', body.credentialIdDigest);
  if (linked) {
    const match = /^eip155:(\d+):(0x[0-9a-fA-F]{40})$/.exec(linked);
    if (!match || match[1] !== String(CHAIN_ID)) return refused();
    sa = match[2] as Address;
  } else {
    if (body.linkedOnly || !body.pubKeyX || !body.pubKeyY) return refused();
    try {
      sa = await accounts.getAddressForAgentAccount({
        mode: 0,
        custodians: [],
        passkey: { credentialIdDigest: body.credentialIdDigest as Hex, x: BigInt(body.pubKeyX), y: BigInt(body.pubKeyY) },
        salt: 0n,
      });
    } catch (e) {
      return json({ error: 'SA address derivation failed', detail: String(e) }, 502);
    }
  }

  if (!(await isDeployedSoon(accounts, sa)) || !(await accounts.hasPasskey(sa, body.credentialIdDigest as Hex))) {
    return linked ? refused() : json({ status: 'bootstrap' });
  }

  // Proof-of-possession: the registered passkey must have signed THIS challenge.
  const valid = await verifySignatureClassified(createPublicClient({ transport: http(env.RPC_URL || DEFAULT_RPC_URL) }), { signer: sa, digest: body.challenge, signature: body.signature }).catch(() => false);
  if (!valid) return json({ error: 'passkey signature invalid (proof-of-possession failed)' }, 401);
  // …and it must be THAT passkey's signature: the account accepts any custodian's, so a valid signature by another
  // credential beside a named passkey id would mint a session naming a passkey that did not sign (audit 2026-12-02
  // CR-5 / H-15 review). The assertion carries the id of the key that signed; it must be the one named.
  const signedBy = await candidateCredentials(body.challenge as Hex, body.signature as Hex);
  if (!signedBy.some((c) => c.kind === 'passkey' && c.digest.toLowerCase() === body.credentialIdDigest!.toLowerCase())) {
    return json({ error: 'the signature is not this passkey\'s (proof-of-possession failed)' }, 401);
  }

  const sub = toCanonicalAgentId(CHAIN_ID, sa);
  const { signer } = await getServer(env);
  const token = await mintAgentSession(
    { sub, principal, assurance: 'onchain-confirmed', aud: body.aud, iss, ttlSeconds: HOME_SIGN_IN_TTL },
    signer,
  );
  await recordCredentialFacet(env.AUTH_CODES, principal, sub);
  return withRecognition(json({ status: 'issued', token, agent: sa }), { request, env }, { sub, principal, assurance: 'onchain-confirmed', ttlSeconds: HOME_SIGN_IN_TTL });
};
