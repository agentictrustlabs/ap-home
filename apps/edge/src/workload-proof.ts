// Estate adapter for spec 450 §5.2–5.3. A successful proof authenticates a workload.
// Only downstream admission can authorize an action. Never take a binding, a JWK,
// the admitted actor, the time or a validation result from a caller's headers.
import {
  checkResolvedWorkloadBinding, parseSignatureInput, rfc7638Thumbprint, verifyHttpSignature,
  webCryptoHttpSignatureVerifier, workloadIdentifierFor,
  type AdmissionRequest, type HttpSignatureNonceStore, type WorkloadIdentityBindingResolver,
} from '@agenticprimitives/admission';
import { createWorkloadProofVerifier } from '@agenticprimitives/agent-profile';

export interface WorkloadDoor {
  environment: string;
  trustDomain: string;
  chainId: number;
  authority: string;
  clientId: string;
  keyPurpose: string;
  bindings: WorkloadIdentityBindingResolver;
  publicKey: (keyPurpose: string) => Promise<JsonWebKey | null>;
  accounts: Parameters<typeof createWorkloadProofVerifier>[0];
  // The deployment provides one atomic consume across all instances, never a Worker-local set.
  nonces: HttpSignatureNonceStore;
}

const deny = (reason: string) => ({ ok: false as const, reason });

/** Called with the original request before dispatch and a separately resolved actor.
 * Throws from a dependency, an incomplete proof or a missing replay store all deny. */
export async function verifyWorkloadRequest(
  req: Request, actorRequest: AdmissionRequest, door: WorkloadDoor, now: Date = new Date(),
) {
  try {
    const url = new URL(req.url);
    if (url.protocol !== 'https:' || url.host !== door.authority || url.hash || url.username || url.password ||
      req.method !== 'POST' || url.pathname !== '/aims/workload-binding' || url.search ||
      !door.nonces || !door.environment || !/^workload-key:[a-zA-Z0-9._:-]+$/.test(door.keyPurpose)) return deny('destination');
    const agent = actorRequest.actor.actingAgentId;
    const id = workloadIdentifierFor(agent, door.trustDomain);
    const claimed = req.headers.get('x-ap-workload');
    if (claimed !== id.value || !agent.startsWith('eip155:' + door.chainId + ':')) return deny('identifier');
    const headers: Record<string,string> = {};
    req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    const inputs = parseSignatureInput(headers['signature-input'] ?? '');
    const input = inputs[0];
    if (inputs.length !== 1 || !input || input.params.keyid !== door.keyPurpose ||
      !input.components.includes('content-type') || headers['content-type'] !== 'application/json' ||
      input.params.alg !== 'ecdsa-p256-sha256' || !input.params.nonce ||
      Object.keys(headers).some(k => k.startsWith('x-ap-') && !input.components.includes(k))) return deny('coverage');
    // Reject large, alternate or ambiguous payloads before any chain reads.
    const reader = req.clone().body?.getReader();
    if (!reader) return deny('body');
    const body = new TextEncoder().encode('{"check":true}');
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > body.length - bytes || value.some((b, i) => body[bytes+i] !== b)) {
        void reader.cancel().catch(() => {});
        return deny('body');
      }
      bytes += value.length;
    }
    if (bytes !== body.length) return deny('body');
    const at = now.toISOString();
    const binding = await door.bindings.resolve({
      identifierType: id.type, identifierValue: id.value, at, environment: door.environment,
    });
    if (!binding || binding.environment !== door.environment || binding.assurance !== 'deployment-config' ||
      binding.proofRef?.chainId !== door.chainId || binding.proofRef.binding?.clientId !== door.clientId ||
      binding.proofRef.binding.alg !== 'ES256') return deny('binding');
    const jwk = await door.publicKey(door.keyPurpose);
    if (!jwk || 'd' in jwk || jwk.crv !== 'P-256' || jwk.kty !== 'EC') return deny('key');
    const thumbprint = await rfc7638Thumbprint(jwk);
    if (!thumbprint || checkResolvedWorkloadBinding(binding, actorRequest, id, now, thumbprint).length) return deny('binding');
    if (!await createWorkloadProofVerifier(door.accounts)({ binding, at })) return deny('account');
    const proof = await verifyHttpSignature({
      message: { method: req.method, authority: url.host, path: url.pathname, scheme: 'https', headers,
        body },
      keys: { resolve: async kid => kid === door.keyPurpose ? webCryptoHttpSignatureVerifier(jwk, 'ES256') : null },
      now: Math.floor(now.getTime() / 1000), nonces: door.nonces, requireNonce: true,
      strictProfile: { bindingThumbprint: thumbprint, maxLifetimeSeconds: 60 },
    });
    return proof.ok ? { ok: true as const, identifier: id.value, bindingId: binding.bindingId, evidence: proof.evidence }
      : deny(proof.reason);
  } catch { return deny('unavailable'); }
}
