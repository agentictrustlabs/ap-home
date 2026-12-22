// Spec 450 §5.3. Only this fixed, read-only probe is signable by this adapter.
// Supply the workload grant and the target from deployment configuration.
import { httpSignatureBase, parseSignatureInput, rfc7638Thumbprint, workloadIdentifierFor } from '@agenticprimitives/admission';
import { createAkcsEs256Signer, type AgenticKmsConfig } from '@agenticprimitives/key-custody';

interface WorkloadProbe {
  authority: string;
  agent: string;
  trustDomain: string;
  keyId: string;
  keyPurpose: string;
  boundThumbprint: string;
}

const path = '/aims/workload-binding';
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

export async function workloadProbe(kms: AgenticKmsConfig, target: WorkloadProbe, now = new Date()): Promise<Request> {
  const { authority, keyId, keyPurpose } = target;
  if (!/^[a-z0-9.-]+$/.test(authority) || new URL('https://' + authority).host !== authority ||
    !/^workload-key:[a-zA-Z0-9._:-]+$/.test(keyPurpose) || !keyId || !target.boundThumbprint)
    throw Error('Invalid workload probe configuration');
  const identifier = workloadIdentifierFor(target.agent, target.trustDomain);
  const signer = await createAkcsEs256Signer(kms, { keyId, signingPurpose: 'ES256_WORKLOAD_SHA256' });
  if (await rfc7638Thumbprint(signer.publicJwk()) !== target.boundThumbprint) throw Error('Unexpected workload key');
  const body = '{"check":true}';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  const created = Math.floor(now.getTime() / 1000);
  const input = 'sig1=("@method" "@authority" "@path" "content-type" "content-digest" "x-ap-workload")' +
    `;created=${created};expires=${created + 45};nonce="${crypto.randomUUID()}";keyid="${keyPurpose}";alg="ecdsa-p256-sha256"`;
  const headers = {
    'content-type': 'application/json', 'x-ap-workload': identifier.value,
    'content-digest': 'sha-256=:' + base64(new Uint8Array(digest)) + ':', 'signature-input': input,
  };
  const base = httpSignatureBase(parseSignatureInput(input)[0]!, { method: 'POST', authority, path, headers, body });
  const signature = await signer.signHttpSignatureBase(base);
  return new Request('https://' + authority + path, {
    method: 'POST', headers: { ...headers, signature: 'sig1=:' + base64(signature) + ':' }, body, redirect: 'error',
  });
}
