// Spec 470. Independent authorities on an isolated, synthetic AP1 installation.
// The chain, custody proof readers and key service are local test ports. The two
// standing approvals, child signature, issuer signature and all policy checks run.
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { LocalEs256Signer } from '@agenticprimitives/key-custody';
import { encodeFunctionData, keccak256, serializeErc6492Signature, sha256, zeroHash, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { agentAccountFactoryAbi } from '@agenticprimitives/agent-account';
import { reservedOperation, reservedRequestDigest, reservedTerms } from '@ap-home/shared/person-access';
import * as reader from '../src/private-agent-reader.js';
import type { PrivateAgentReader } from '../src/private-agent-gate.js';
import { ap1 } from '../src/private-agent-reader-ap1.js';
import { decodeReserved, encodeReserved, reservedVerifier } from '../src/reserved-evidence.js';
import { estateVcFacetCredentialTypes, estateCredentialType, type EstateEvidenceOrder } from '../src/estate-credential-types.js';
import { estateCredential } from '../src/estate-membership-issuer.js';
import { signApprovedEstateBadge } from '../src/estate-badge-issue.js';
import { authorityConfig, type EstateEvidenceRequest } from '../src/evidence/authority.js';
import { externalIssuance, type EstateBadgeOrder } from '../src/evidence/client.js';
import { createEstateBadgeApprover } from '../src/evidence/estate-approver.js';
import { estateApproverPorts, type EstateApproverEnv } from '../src/evidence/estate-approver-worker.js';
import { estateAuthorityPorts, estateAuthorityRequest, type EstateAuthorityEnv } from '../src/evidence/estate-authority-worker.js';
import { callBroker } from '../src/evidence/email-transport.js';
import { estateSignerConfig, type KeyServiceSign } from '../src/evidence/estate-signer.js';
import { directSigner, RELEASE_EVIDENCE, RELEASE_REVISION, releaseFixture, tokenHashOf } from './helpers/direct-signer.js';
import { keyServiceFake } from './helpers/key-service-fake.js';
import { estateEvidencePins } from '../src/evidence/estate-evidence-broker.js';
import { buildIssuanceStanding } from '../src/evidence/issuance-standing.js';
import { objectLedger } from '../src/evidence/object-ledger.js';
import { issuanceChain } from './helpers/issuance-chain.js';
import { mapStorage } from './helpers/object-storage.js';

const estate = 'ap1-estate', chainId = 3432073, homeOrigin = 'https://ap1.agenticprimitives.net';
const keyId = 'issuer-key:vc-jose:ap1-estate-connect-1', akcsKeyId = 'ephemeral-issuer';
const a = (c: string) => ('0x' + c.repeat(40)) as Address;
const hash = (text: string) => sha256(new TextEncoder().encode(text));
const issuer = reservedTerms.issuer, actor = a('2'), member = a('3');
const enforcers = { delegationManager: a('4'), digestBinding: a('5'), timestamp: a('6'), allowedMethods: a('7'), allowedTargets: a('8'), value: a('9') };
const token = 'i'.repeat(48), approverToken = 'a'.repeat(48);
const audience = RELEASE_EVIDENCE.audience;
const deployed = estateCredentialType('member'), reserved = estateCredentialType('reserved');
const profile = reserved.profile(homeOrigin);
const terms = { chainId, issuer, homeOrigin, issuerKeyId: keyId, audience, enforcers };

async function fixture() {
  const seconds = () => Math.floor(Date.now() / 1000);
  const at = seconds(), window = { validFrom: at - 10, expiresAt: at + 3600 };
  // Only the final chain observation is simulated. All three stations independently
  // parse the actual request, recover the controller and reconstruct its envelope.
  const controller = privateKeyToAccount(generatePrivateKey());
  const init = { mode: 0, custodians: [controller.address], trustees: [], initialPasskeyX: 0n,
    initialPasskeyY: 0n, initialPasskeyRpIdHash: zeroHash, initialPasskeyCredentialIdDigest: zeroHash };
  const factoryCalldata = encodeFunctionData({ abi: agentAccountFactoryAbi, functionName: 'createAgentAccount',
    args: [init, [0, 0, 0, 0, 0, 0, 0], 0n] });
  const initializationDigest = keccak256(factoryCalldata);
  const plan = { chainId, address: member, factory: ap1.factory.address, factoryCalldata, initializationDigest };
  const proof = { ...reservedTerms, owner: member, method: 'siwe-eoa' as const, controller: controller.address.toLowerCase() as Address,
    nonce: hash('nonce'), sessionId: hash('session'), enrollment: hash('enrollment'), initializationDigest, created: at, expires: at + 300 };
  const operation = reservedOperation(proof), digest = reservedRequestDigest(proof);
  const signature = await controller.signMessage({ message: { raw: digest } });
  const receipt = encodeReserved({ proof, plan, signature });
  const wrapper = serializeErc6492Signature({ address: plan.factory, data: factoryCalldata, signature });
  const observation = vi.fn<PrivateAgentReader['verify']>(async q =>
    q.purpose === 'account-signature' && q.wrapper === wrapper && q.digest === digest && q.plan.address === member);
  const createReader = vi.spyOn(reader, 'createPrivateAgentReader').mockImplementation(() => ({
    verify: observation, state: async () => 'undeployed', describe: async () => null,
  }));
  onTestFinished(() => { createReader.mockRestore(); });
  const chain = issuanceChain(terms);
  const scope = { ...terms, approver: chain.approver, delegationManager: enforcers.delegationManager, profile: 'reserved' as const };
  const parent = buildIssuanceStanding(scope);
  chain.approved.add(parent.standingHash);

  const signingKey = LocalEs256Signer.generate();
  const { x, y } = signingKey.publicJwk();
  const publicKeyJwk = { kty: 'EC', crv: 'P-256', x: x!, y: y! };
  const facet = { keyId, subjectAgent: issuer, suite: 'es256-vc-jose', publicKeyJwk, credentialTypes: [...estateVcFacetCredentialTypes(undefined)] };
  const credentialType = 'urn:ap:EstateMembership';
  const v1 = { credentialType, akcsKeyId, badge: { estate, homeOrigin, publicKeyJwk, ...deployed.profile(homeOrigin).pins } };
  const v2 = { ...v1, profile: 'reserved' as const, standing: parent.pins, badge: { ...v1.badge, ...profile.pins } };
  const common = { actor, subject: issuer, keyId, kind: 'estate-membership' as const };
  const evidence = RELEASE_EVIDENCE;
  const config = { chainId, tenantId: estate, enforcers, ...evidence,
    facets: [{ ...common, ...v1, standing: chain.built.pins }, { ...common, ...v2 }],
    callers: [{ role: 'issuer', actor, tokenHash: hash(token), ...window }] };
  const station = { baseUrl: 'https://kms.example', estate, tenantId: estate, chainId, subject: issuer, actor, keyId, enforcers,
    types: [v1, v2], standing: chain.built.pins, evidence };
  const order: EstateBadgeOrder = { kind: common.kind, credentialType, subject: issuer, member, operation, keyId, akcsKeyId, profile: 'reserved' };
  const connection = { estate, chainId, member, operation, observedAt: at, expiresAt: at + 300 };
  const slots = [{ list: keyId, index: 17 }, { list: 'issuer-key:sd-jwt:ap1-estate-connect-1', index: 18 }];
  const credential = estateCredential(reserved, { estate, estateName: 'Synthetic estate', homeOrigin, chainId, issuer, keyId, akcsKeyId }, connection, slots);
  const kept = { type: 'reserved', connection, evidence: { kind: 'reserved-session', receipt },
    badge: { definition: profile.definition, policy: profile.policy, credential,
      reservation: { issuer: 'eip155:' + chainId + ':' + issuer, operation, policyDigest: profile.pins.policyDigest, slots } } };
  function ledger() {
    const state = objectLedger(mapStorage(), seconds);
    return { idFromName: (name: string) => name, get: () => state };
  }
  const approved = { approver: true, authority: true, signer: true };
  const verify = (layer: keyof typeof approved) => vi.fn(async (q: EstateEvidenceOrder) =>
    approved[layer] && await reservedVerifier({ TOWN_EPOCH: ap1.epoch })(q));
  const readers = { approver: verify('approver'), authority: verify('authority'), signer: verify('signer') };
  const custody = vi.fn(async () => true);
  const accreditation = { uid: hash('accredited'), chainId, rootDigest: hash('root') };
  const accredits = vi.fn(async (q: { typeDefinition: string; credentialType: string }) => ({
    decision: q.typeDefinition === v1.badge.definitionDigest && q.credentialType === deployed.typeId ? 'accredited' : 'unknown',
    root: { digest: accreditation.rootDigest },
  }));
  const approverEnv = {
    AUTHORITY_CONFIG: JSON.stringify(config), ISSUANCE_STANDING: JSON.stringify(chain.built.standing),
    ISSUANCE_RESERVED_STANDING: JSON.stringify(parent.standing), APPROVER_STATE: ledger(),
    APPROVER_CALLER: JSON.stringify({ tokenHash: hash(approverToken), ...window }),
    ESTATE_MEMBERSHIP_HOST_TOKEN: 'private-test', ESTATE_MEMBERSHIP_HOST: { kept: async () => kept },
    ACCREDITATION: JSON.stringify(accreditation), MEMBERSHIP_ACCREDITATION: { resolve: accredits },
  } as unknown as EstateApproverEnv;
  const child = vi.fn(chain.sign);
  const approve = createEstateBadgeApprover(estateApproverPorts(approverEnv,
    { now: seconds, custodies: custody, reserved: readers.approver, facet: async () => facet, sign: child }));
  // Exercise the real direct signer, including its SQLite spend, release
  // signer and purpose-constrained key service, without a network transport.
  const revision = { tenantId: estate, keyId: '11111111-2222-4333-8444-555555555555',
    publicationKeyId: 'issuer-publication:ap1-estate-connect-1', issuer: 'eip155:' + chainId + ':' + issuer };
  const release = releaseFixture(seconds, [{ estate, revision,
    issuance: { subject: issuer, issuerKeyId: keyId, credentialTypes: [deployed.signedType] } }]);
  const keys = keyServiceFake({ now: seconds, evidence: { ...evidence, publicJwk: release.evidenceKey.publicJwk() },
    callers: { station: { purposes: [keyId], signing: ['ES256_ISSUE_SHA256'] } },
    keys: { [akcsKeyId]: { curve: 'P-256', purpose: keyId, signer: signingKey } } });
  const sign = vi.fn(async (q: Parameters<KeyServiceSign>[0]) => {
    if (q.caller !== 'issue' || q.tenantId !== estate || q.purpose !== 'ES256_ISSUE_SHA256') throw Error('scope');
    return keys.issue('station', q.keyId, q.message, q.evidence?.evidenceToken);
  });
  const publication = {
    pins: { estate, homeOrigin, ...revision, lists: slots.map(slot => slot.list),
      evidence: RELEASE_REVISION, chainId, townEpoch: 'ep_town', resolver: a('a'), predicate: hash('predicate'), maxPerHour: 6 },
    keys: { lists: [{ akcsKeyId, publicKeyJwk }, { akcsKeyId: 'second-key', publicKeyJwk: release.evidenceJwk }],
      revision: { publicKeyJwk: release.revisionJwk } },
  };
  const signerToken = 's'.repeat(48), vaultToken = 'v'.repeat(48);
  const { baseUrl, ...issuePins } = station;
  const parsed = estateSignerConfig(JSON.stringify({ kms: { baseUrl }, issue: issuePins, publication,
    callers: { issue: { ...window, tokenHash: tokenHashOf(signerToken) }, publication: { ...window, tokenHash: tokenHashOf(vaultToken) } } }));
  const signer = directSigner(parsed, { issue: signerToken, publication: vaultToken }, Date.now, {
    sign, release: release.client(), custodies: custody, reserved: readers.signer, readCommitment: async () => hash('unused'),
  });
  onTestFinished(() => signer.db.close());
  const broker = (request: EstateEvidenceRequest) => callBroker({
    BROKER_CALLER: signerToken, BROKER_STATION: 'estate-direct', ESTATE_SIGNER: signer.service,
  }, 'issue', request);
  const authorityEnv = { AUTHORITY_CONFIG: JSON.stringify(config), APPROVER_TOKEN: approverToken,
    ESTATE_APPROVER: { fetch: approve }, AUTHORITY_LEDGER: ledger() } as unknown as EstateAuthorityEnv;
  const ask = vi.fn(async (request: EstateEvidenceRequest) => {
    const answer = await broker(request);
    if (typeof answer.signature !== 'string') throw Error('no signature');
    return answer.signature;
  });
  const ports = () => estateAuthorityPorts(authorityEnv, {
    now: seconds, custodies: custody, reserved: readers.authority, checks: async () => chain.checks(), estateSignature: ask,
  });
  const source = { CHAIN_ID: String(chainId), AKCS_TENANT_ID: estate, CREDENTIAL_EVIDENCE: JSON.stringify({ url: evidence.issuer, issuer: token }) };
  const prepareIssuance = externalIssuance({ ...source,
    ESTATE_CREDENTIAL_EVIDENCE: { fetch: request => estateAuthorityRequest(request, ports) } })!;
  const issue = (request: EstateBadgeOrder = order) => signApprovedEstateBadge(
    { prepareIssuance, issuingSign: async () => { throw Error('no local signing'); } }, request, credential, facet);
  return { order, issue, chain, scope, parent, sign, child, readers, approved, custody, source, kept, ask, broker, release,
    approverEnv, authorityEnv, station, config, v1, v2, receipt, observation };
}

describe('reserved Estate Member at the three independent issuance stations', () => {
  it('signs only the reserved policy under its own grant and spends each operation once', async () => {
    const w = await fixture();
    const { jwt } = await w.issue();
    const vc = JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString());
    const expectMembership = { member, issuerDid: 'did:web:ap1.agenticprimitives.net:a:' + issuer, chainId, homeOrigin };
    expect(reserved.matches(vc, expectMembership)).toBe(true);
    expect(deployed.matches(vc, expectMembership)).toBe(false);
    expect(JSON.stringify(vc)).not.toContain(w.receipt);
    expect(w.observation).toHaveBeenCalledTimes(5);
    expect(w.readers.approver).toHaveBeenCalledTimes(2);
    expect(w.readers.authority).toHaveBeenCalledTimes(2);
    expect(w.readers.signer).toHaveBeenCalledTimes(1);
    expect(w.custody).not.toHaveBeenCalled();
    expect(w.child).toHaveBeenCalledTimes(1);
    await expect(w.issue()).rejects.toThrow();
    await expect(w.broker(w.ask.mock.calls[0]![0])).rejects.toThrow();
    expect(w.release.state.asked).toHaveLength(1);
    expect(w.sign).toHaveBeenCalledTimes(1);
  });

  it.each(['approver','authority','signer'] as const)('refuses if the %s cannot establish control', async layer => {
    const w = await fixture();
    w.approved[layer] = false;
    await expect(w.issue()).rejects.toThrow();
    expect(w.readers[layer]).toHaveBeenCalled();
    expect(w.custody).not.toHaveBeenCalled();
    expect(w.sign).not.toHaveBeenCalled();
  });

  it('rechecks control after signing before handing the credential back', async () => {
    const w = await fixture();
    w.readers.authority.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(w.issue()).rejects.toThrow();
    expect(w.sign).toHaveBeenCalledTimes(1);
    expect(w.readers.authority).toHaveBeenCalledTimes(2);
  });

  it('requires the independently approved reserved grant, with exactly the reserved scope', async () => {
    const w = await fixture();
    expect(() => buildIssuanceStanding({ ...w.scope, ruleIds: [deployed.ruleId] })).toThrow();
    w.approverEnv.ISSUANCE_RESERVED_STANDING = w.approverEnv.ISSUANCE_STANDING;
    await expect(w.issue()).rejects.toThrow();
    expect(w.child).not.toHaveBeenCalled();
    w.approverEnv.ISSUANCE_RESERVED_STANDING = JSON.stringify(w.parent.standing);
    w.chain.revoked.add(w.parent.standingHash);
    await expect(w.issue()).rejects.toThrow();
    expect(w.sign).not.toHaveBeenCalled();
  });

  it('rejects an unlabelled order, a substituted approval, and an absent private authority', async () => {
    const w = await fixture();
    const { profile: _profile, ...unlabelled } = w.order;
    await expect(w.issue(unlabelled)).rejects.toThrow();
    w.kept.evidence.receipt += 'x';
    await expect(w.issue()).rejects.toThrow();
    expect(w.sign).not.toHaveBeenCalled();
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('unexpected network'));
    try {
      await expect(externalIssuance(w.source)!(w.order)).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });

  it('refuses a different controller signature before a child or credential is signed', async () => {
    const w = await fixture();
    const q = decodeReserved(w.receipt);
    const other = privateKeyToAccount(generatePrivateKey());
    const signature = await other.signMessage({ message: { raw: reservedRequestDigest(q.proof) } });
    w.kept.evidence.receipt = encodeReserved({ ...q, signature });
    await expect(w.issue()).rejects.toThrow();
    expect(w.observation).not.toHaveBeenCalled();
    expect(w.child).not.toHaveBeenCalled();
    expect(w.sign).not.toHaveBeenCalled();
  });

  it('refuses a reserved order with only the deployed policy installed or with evidence in place of a signature', async () => {
    const w = await fixture();
    w.authorityEnv.AUTHORITY_CONFIG = JSON.stringify({ ...w.config, facets: w.config.facets.slice(0, 1) });
    await expect(w.issue()).rejects.toThrow();
    expect(w.child).not.toHaveBeenCalled();
    const answer = externalIssuance({ ...w.source, ESTATE_CREDENTIAL_EVIDENCE: { fetch: async () =>
      Response.json({ input: 'a.b', evidenceToken: 'a.b.' + 'z'.repeat(86), disclosures: [] }) } })!;
    await expect(answer(w.order)).rejects.toThrow();
    expect(w.sign).not.toHaveBeenCalled();
  });

  it('rejects policy or grant reuse at config load, before any signing', async () => {
    const w = await fixture();
    for (const patch of [{ badge: w.v1.badge }, { standing: w.chain.built.pins }, { standing: undefined }, { profile: undefined },
      { akcsKeyId: 'another-key' }, { credentialType: estateCredentialType('email').typeId }]) {
      expect(estateEvidencePins.safeParse({ ...w.station, types: [w.v1, { ...w.v2, ...patch }] }).success).toBe(false);
      const [base, extra] = w.config.facets;
      expect(authorityConfig.safeParse({ ...w.config, facets: [base, { ...extra, ...patch }] }).success).toBe(false);
    }
  });
});
