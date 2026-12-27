import { workloadProbe } from '../../../agent-runtime/src/workload-probe';
const { createSigner } = vi.hoisted(() => ({ createSigner: vi.fn() }));
// The runtime's own copy: this Worker does not depend on key custody, so the bare name would mock nothing it loads.
vi.mock('../../../agent-runtime/node_modules/@agenticprimitives/key-custody', () => ({ createAkcsEs256Signer: createSigner }));
import { classifiedSignatureVerifier } from '@ap-home/shared/classified-signature';
import { expect, it, vi } from 'vitest';
import { clientKeyBindingDigest } from '@agenticprimitives/agent-profile';
import { httpSignatureBase, parseSignatureInput, rfc7638Thumbprint, workloadIdentifierFor,
  type AdmissionRequest, type WorkloadIdentityBinding } from '@agenticprimitives/admission';
import { verifyWorkloadRequest, type WorkloadDoor } from '../../src/workload-proof';

const now = new Date('2026-12-21T00:00:00Z'), time = now.getTime() / 1000;
const address = '0x1111111111111111111111111111111111111111', agent = 'eip155:3432073:' + address;
const domain = 'home.example', authority = 'edge.example', clientId = 'https://runtime.example/workload.json';
const purpose = 'workload-key:estate', url = 'https://' + authority + '/aims/workload-binding';
const actor = { actor: { actingAgentId: agent, runtimeId: 'runtime' } } as AdmissionRequest;
const identifier = workloadIdentifierFor(agent, domain);
const text = new TextEncoder();
async function setup(lifetime = 45) {
  // Disposable test key only. The door receives just a JWK and the two chain read ports.
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign','verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
  const binding = { canonicalAgentId: agent, scope: 'workload' as const, clientId,
    jwkThumbprint: (await rfc7638Thumbprint(jwk))!, alg: 'ES256' as const, custodyEpoch: 7, notBefore: time-120, notAfter: time+60 };
  const expected = clientKeyBindingDigest(binding, 3432073, address);
  const record: WorkloadIdentityBinding = {
    schemaVersion: '2', bindingId: 'b1', bindsAgentId: agent, bindsRuntimeId: 'runtime', identifier,
    environment: 'test', issuerAgentId: agent, issuerAuthorityRef: 'self', status: 'ACTIVE',
    validFrom: new Date(now.getTime()-60000).toISOString(), validUntil: new Date(now.getTime()+60000).toISOString(),
    revision: 1, assurance: 'deployment-config', proofRef: { binding, chainId: 3432073, verifyingContract: address, signature: '0x1234' },
  };
  const seen = new Set<string>();
  const door: WorkloadDoor = { environment: 'test', trustDomain: domain, chainId: 3432073, clientId, authority,
    keyPurpose: purpose, publicKey: async () => jwk, bindings: { resolve: async () => record },
    accounts: { readAccountState: async () => ({ codeClass: 'contract', custodyEpoch: 7n }),
      erc1271Verifier: classifiedSignatureVerifier({
        getCode: async () => '0x600001',
        readContract: async ({ address: to, functionName, args }: { address: string; functionName: string; args: string[] }) =>
          to === address && functionName === 'isValidSignature' && args[0] === expected && args[1] === '0x1234'
            ? '0x1626ba7e' : '0xffffffff',
      }) },
    nonces: { consume: async (kid, n) => { if (seen.has(kid+n)) return 'replay'; seen.add(kid+n); return 'consumed'; } },
  };
  const body = '{"check":true}';
  const digest = Buffer.from(await crypto.subtle.digest('SHA-256', text.encode(body))).toString('base64');
  const params = `sig1=("@method" "@authority" "@path" "content-type" "content-digest" "x-ap-workload");created=${time};expires=${time+lifetime};nonce="n1";keyid="${purpose}";alg="ecdsa-p256-sha256"`;
  const headers = { 'content-type': 'application/json', 'x-ap-workload': identifier.value, 'content-digest': 'sha-256=:' + digest + ':', 'signature-input': params };
  const base = httpSignatureBase(parseSignatureInput(params)[0]!, { method: 'POST', authority, path: '/aims/workload-binding', headers, body });
  const signed = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, text.encode(base));
  const request = new Request(url, { method: 'POST', headers: { ...headers, signature: 'sig1=:' + Buffer.from(signed).toString('base64') + ':' }, body });
  return { door, record, request, seen, kp, jwk, binding };
}
it('accepts a covered request once and preserves the original request body', async () => {
  const { request, door } = await setup();
  expect(await verifyWorkloadRequest(request, actor, door, now)).toMatchObject({ ok: true, bindingId: 'b1' });
  expect(await verifyWorkloadRequest(request, actor, door, now)).toMatchObject({ ok: false });
  expect(await request.json()).toEqual({ check: true });
});
it('rejects substitutions before consuming a nonce', async () => {
  const { request, door, record, seen } = await setup();
  const check = async () => expect((await verifyWorkloadRequest(request, actor, door, now)).ok).toBe(false);
  request.headers.set('x-ap-extra', 'uncovered'); await check(); request.headers.delete('x-ap-extra');
  expect((await verifyWorkloadRequest(new Request(url, { method: 'POST', headers: request.headers, body: '{}' }), actor, door, now)).ok).toBe(false);
  record.bindsRuntimeId = 'other'; await check(); record.bindsRuntimeId = 'runtime';
  record.status = 'REVOKED'; await check(); record.status = 'ACTIVE';
  record.proofRef.signature = '0x0000'; await check(); record.proofRef.signature = '0x1234';
  door.accounts.readAccountState = async () => ({ codeClass: 'contract', custodyEpoch: 8n }); await check();
  door.accounts.readAccountState = async () => ({ codeClass: 'eip7702-designator', custodyEpoch: 7n }); await check();
  expect(seen.size).toBe(0);
});
it('rejects signatures over 60 seconds, missing bindings and a different actor', async () => {
  const { request, door } = await setup(61);
  expect((await verifyWorkloadRequest(request, actor, door, now)).ok).toBe(false);
  const valid = await setup();
  expect((await verifyWorkloadRequest(valid.request, { ...actor, actor: { ...actor.actor, runtimeId: 'unbound' } }, valid.door, now)).ok).toBe(false);
  valid.door.bindings.resolve = async () => null;
  expect((await verifyWorkloadRequest(valid.request, actor, valid.door, now)).ok).toBe(false);
});

it('accepts the runtime probe and refuses substitution before external signing', async () => {
  const { door, kp, jwk, binding } = await setup();
  const sign = vi.fn(async (base: string) => new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, text.encode(base))));
  createSigner.mockResolvedValue({ publicJwk: () => jwk, signHttpSignatureBase: sign });
  const cfg = { baseUrl: 'https://kms.example', tenantId: 'test', tokenProvider: async () => { throw Error('test'); } };
  const target = { authority, agent, trustDomain: domain, keyId: 'test', keyPurpose: purpose, boundThumbprint: binding.jwkThumbprint };
  const signed = await workloadProbe(cfg, target, now);
  expect(createSigner).toHaveBeenCalledWith(cfg, { keyId: 'test', signingPurpose: 'ES256_WORKLOAD_SHA256' });
  expect(signed.redirect).toBe('error');
  expect(sign.mock.calls[0]![0]).toContain('"@signature-params": ');
  expect((await verifyWorkloadRequest(new Request(url+'?extra=x', signed.clone()), actor, door, now)).ok).toBe(false);
  expect((await verifyWorkloadRequest(signed, actor, door, now)).ok).toBe(true);
  await expect(workloadProbe(cfg, { ...target, boundThumbprint: 'other' }, now)).rejects.toThrow('Unexpected');
  await expect(workloadProbe(cfg, { ...target, authority: 'user@elsewhere' }, now)).rejects.toThrow('Invalid');
  expect(sign).toHaveBeenCalledTimes(1);
});
