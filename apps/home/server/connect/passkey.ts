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
import { HomeAccountClient } from '../../src/lib/estate-account-client';
import { HOME_SIGN_IN_TTL } from '../_lib/session-ttl';
import { mintAgentSession } from '@agenticprimitives/connect';
import { AgentAccountClient } from '@agenticprimitives/agent-account';
import { toCanonicalAgentId } from '@agenticprimitives/identity-directory-adapters';
import type { Address, CredentialPrincipal, Hex } from '@agenticprimitives/types';
import { getServer, json, resolveOrigin, type FnContext } from '../_lib/server-broker';
import { withRecognition } from '../_lib/recognition';
import { recordCredentialFacet, readCredentialFacet } from '../../src/lib/kv-indexer';
import { CHAIN_ID, CONTRACTS, DEFAULT_RPC_URL } from '../../src/lib/chain';
import { candidateCredentials } from '../_lib/signing-credential';
import { deviceSetup, setupRequested } from '../_lib/full-home';
import { openPrivateAgent, reservedAgentBarrier } from '../_lib/private-agent';
import { privateChoice, privateFailure, privateFacetMatches, takePrivateChallenge, ordinaryChallenge, isReservedCandidate, type SignInScope } from '../_lib/private-sign-in';
import { createPublicClient, http, sha256, toHex } from 'viem';
import { verifySignatureClassified } from '@ap-home/shared/classified-signature';

type DirectKey = { credentialIdDigest: string; pubKeyX: string; pubKeyY: string };

function directPasskey(key: DirectKey, iss: string) {
  const xy = (v: string) => {
    if (typeof v !== 'string' || !/^[1-9][0-9]{0,77}$/.test(v)) throw Error('invalid_key');
    const value = BigInt(v);
    if (value >= (1n << 256n)) throw Error('invalid_key');
    return value;
  };
  if (!/^0x(?!0{64}$)[0-9a-f]{64}$/.test(key.credentialIdDigest)) throw Error('invalid_key');
  // Same salt and RP digest as derivePasskeySa + bootstrapWithPasskey.
  return { mode: 0, custodians: [], salt: 0n, passkey: {
    credentialIdDigest: key.credentialIdDigest as Hex, x: xy(key.pubKeyX), y: xy(key.pubKeyY),
    rpIdHash: sha256(toHex(new URL(iss).hostname)),
  } };
}

async function reservedPasskey(ctx: FnContext, key: DirectKey, challenge: string, signature: string, aud: string, automatic?: { scope: SignInScope; agent: Address; derived: boolean }) {
  try {
    const scope = automatic?.scope ?? await takePrivateChallenge(ctx, 'passkey', challenge, aud);
    if (!scope || typeof signature !== 'string' || signature.length > 4098 ||
        !/^0x01(?:[0-9a-f]{2})+$/.test(signature)) return privateFailure();
    const spec = directPasskey(key, scope.iss), { credentialIdDigest, x, y } = spec.passkey;
    const candidates = await candidateCredentials(challenge as Hex, signature as Hex);
    if (!candidates.some(c => c.kind === 'passkey' && c.digest === credentialIdDigest)) return privateFailure();
    const agent = automatic?.derived ? automatic.agent.toLowerCase() as Address : (await new AgentAccountClient({
      rpcUrl: ctx.env.RPC_URL || DEFAULT_RPC_URL, chainId: CHAIN_ID,
      entryPoint: CONTRACTS.entryPoint, factory: CONTRACTS.agentAccountFactory,
    }).getAddressForAgentAccount(spec)).toLowerCase() as Address;
    if (automatic && automatic.agent.toLowerCase() !== agent) return privateFailure();
    if (!await privateFacetMatches(ctx.env, 'passkey', credentialIdDigest, toCanonicalAgentId(CHAIN_ID, agent))) return privateFailure();
    const login = { ...scope, chainId: CHAIN_ID, agent, proof: { kind: 'passkey' as const,
      credentialIdDigest, x: toHex(x, {size:32}), y: toHex(y, {size:32}), challenge: challenge as Hex, signature: signature as Hex } };
    if (setupRequested(ctx.request)) return await deviceSetup(ctx, login);
    return await openPrivateAgent(ctx, login, automatic ? 'automatic' : undefined);
  } catch { return privateFailure(); }
}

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
    | { credentialIdDigest?: string; pubKeyX?: string; pubKeyY?: string; challenge?: string; signature?: string; aud?: string }
    | null;
  if (!body?.credentialIdDigest || !body.pubKeyX || !body.pubKeyY || !body.challenge || !body.signature || !body.aud) {
    return json({ error: 'credentialIdDigest, pubKeyX, pubKeyY, challenge, signature, aud required' }, 400);
  }
  if (privateChoice(request)) return reservedPasskey({ request, env }, {
    credentialIdDigest: body.credentialIdDigest, pubKeyX: body.pubKeyX, pubKeyY: body.pubKeyY,
  }, body.challenge, body.signature, body.aud);
  // SEC-024: gate iss through the Host allowlist (closes the gap SEC-006 left on the
  // Connect-auth code path; the broker must NEVER sign sessions with a foreign Host).
  const iss = resolveOrigin(request, env);

  // Single-use challenge.
  const scope = await ordinaryChallenge({ request, env }, 'passkey', body.challenge, body.aud).catch(() => false as const);
  if (scope === false) return env.PRIVATE_AGENT_GATE === undefined
    ? json({ error: 'unknown or expired challenge' }, 400) : privateFailure();

  const principal: CredentialPrincipal = {
    kind: 'passkey',
    id: body.credentialIdDigest,
    assurance: 'onchain-confirmed',
    role: 'custody-grade',
  };

  const accounts = new HomeAccountClient({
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
  // real gate (a wrong/forged facet fails `hasPasskey` → bootstrap), so this is not a weaker-mechanism
  // fallback (ADR-0013): authority is always the on-chain check, regardless of how `sa` was found.
  let sa: Address;
  const linked = await readCredentialFacet(env.AUTH_CODES, 'passkey', body.credentialIdDigest);
  if (linked) {
    sa = (linked.split(':').pop() ?? '') as Address; // CAIP-10 tail
  } else {
    try {
      sa = await accounts.getAddressForAgentAccount(scope
        ? directPasskey({ credentialIdDigest: body.credentialIdDigest, pubKeyX: body.pubKeyX, pubKeyY: body.pubKeyY }, iss)
        : {
        mode: 0,
        custodians: [],
        passkey: { credentialIdDigest: body.credentialIdDigest as Hex, x: BigInt(body.pubKeyX), y: BigInt(body.pubKeyY) },
        salt: 0n,
      });
    } catch (e) {
      if (scope) return privateFailure();
      return json({ error: 'SA address derivation failed', detail: String(e) }, 502);
    }
  }

  if (scope) {
    try {
      if (linked && linked !== toCanonicalAgentId(CHAIN_ID, sa)) return privateFailure();
      if (await isReservedCandidate({ request, env }, scope, sa)) return reservedPasskey({ request, env }, {
        credentialIdDigest: body.credentialIdDigest, pubKeyX: body.pubKeyX, pubKeyY: body.pubKeyY,
      }, body.challenge, body.signature, body.aud, { scope, agent: sa, derived: !linked });
    } catch { return privateFailure(); }
  }
  if (!(await isDeployedSoon(accounts, sa)) || !(await accounts.hasPasskey(sa, body.credentialIdDigest as Hex))) {
    if (scope) return privateFailure();
    if (env.PRIVATE_AGENT_GATE !== undefined) {
      try {
        const target = await accounts.getAddressForAgentAccount(directPasskey({
          credentialIdDigest: body.credentialIdDigest, pubKeyX: body.pubKeyX, pubKeyY: body.pubKeyY,
        }, iss));
        const refusal = await reservedAgentBarrier({ request, env }, target);
        if (refusal) return refusal;
        if (linked && target.toLowerCase() !== sa.toLowerCase()) return privateFailure();
      } catch { return privateFailure(); }
    }
    return json({ status: 'bootstrap' });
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
