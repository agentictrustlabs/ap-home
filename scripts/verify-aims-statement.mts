// LIVE GATE verify-aims-statement — the estate's AIMS conformance statement is GENERATED from its declaration, its
// pinned deployment record and its chain (read live through the runtime's public /rpc read lane), and it is honest
// (aims-w2 H13 + H16). No session, no key.
//
//   [A2A_URL=<an estate's runtime>] npx tsx scripts/verify-aims-statement.mts
//
// Proves: Ring 0's generator accepts every fact (each attested and re-checked: file digests, the timelock delay re-read at
// the attested block); the statement's invariants hold; a development declaration with demo personas on is BLOCKED by
// persona-signing, and a statement is claimable only with no blocker.
// Negative twin (run here, live): the chain fact re-checked against a different block hash is refused.
// Spec 441 W6: an estate that no longer declares `aims.absent.keyService` is read from the key service's own signed caller
// policy (the runtime's /key-service/policy, JWS by the pinned policy signer — AIMS_KEY_POLICY_SIGNER or the town's
// kms.policySigner); a second twin then checks that signature against another signer and must be refused.
import { resolve } from 'node:path';
import { checkAimsConformanceStatement, generateAimsConformanceStatement } from '@agenticprimitives/registry-kit/conformance';
import { gatherAimsInputs, attestationVerifier, keyPolicyOptions, rpcChainReader, type ChainReader } from './aims-statement.mts';
import { estateForRuntime } from './lib/estate-hosts.mts';
import { A2A } from './fixture.mts';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
// A town that publishes its own descriptor (TOWN_DESCRIPTOR_URL): its deployment record is the one its signature
// covers, checked here exactly as the build checks it (estate-oneclick/town.mts sets DEPLOYMENT_FILE), not the package's.
if (process.env.TOWN_DESCRIPTOR_URL) await (await import('./estate-oneclick/town.mts')).resolveTown();
const { d, runtime } = estateForRuntime(ROOT, A2A);
const chain = rpcChainReader(`${runtime}/rpc`);
const now = new Date().toISOString();
const fail = (m: string): never => { console.error(`✗ verify-aims-statement: ${m}`); process.exit(1); };
const kp = await keyPolicyOptions({ declaration: d, runtime, explicit: process.env.AIMS_KEY_POLICY }).catch((e: unknown) => fail(`the key service's caller policy: ${String(e)}`));
const { inputs, subject } = await gatherAimsInputs({ root: ROOT, declarationFile: `estates/${d.id}.estate.json`, now, chain, ...kp }).catch((e: unknown) => fail(String(e)));
const s = await generateAimsConformanceStatement(inputs, { subject, now, verifyAttestation: attestationVerifier(ROOT, chain, kp.policySigner) }).catch((e: unknown) => fail(String(e)));
const violations = checkAimsConformanceStatement(s);
console.log(`${s.estate} · ${s.subject.deployment} · claimable ${s.claimable} · blocked by ${s.blockedBy.join(', ') || 'nothing'}`);
if (violations.length) fail(`invariants: ${violations.join('; ')}`);
const personasOn = d.stage === 'development' && d.homeSettings?.DEMO_PERSONAS_ENABLED === 'true';
if (personasOn && !s.blockedBy.includes('persona-signing')) fail('a development estate with demo personas on is not blocked by persona-signing');
if (s.claimable !== (s.blockedBy.length === 0)) fail('claimable disagrees with blockedBy');
console.log(`  timelock delay read at block ${(inputs.governance.timelock.source.attestation as { blockNumber: string }).blockNumber}: ${inputs.governance.timelock.value.delaySeconds}s`);
// twin: the same facts, a verifier whose chain answers another block hash
const liar: ChainReader = { ...chain, blockHash: async () => `0x${'00'.repeat(32)}` };
const refused = await generateAimsConformanceStatement(inputs, { subject, now, verifyAttestation: attestationVerifier(ROOT, liar, kp.policySigner) }).then(() => false, () => true);
console.log(`  twin (block hash disagrees): ${refused ? '✓ refused' : '✗ accepted'}`);
if (!refused) fail('a chain fact against another block hash was accepted');
if (kp.keyPolicy) {
  console.log(`  keyService from the key service's signed policy (${kp.keyPolicy.ref}): raw ${inputs.keyService.value && 'signsRawDigestForRoleKeys' in inputs.keyService.value ? inputs.keyService.value.signsRawDigestForRoleKeys : '?'}`);
  // twin: the same signed policy, checked against a signer nobody pinned
  const other = attestationVerifier(ROOT, chain, `0x${'11'.repeat(20)}`);
  const forged = await generateAimsConformanceStatement(inputs, { subject, now, verifyAttestation: other }).then(() => false, () => true);
  console.log(`  twin (policy checked against another signer): ${forged ? '✓ refused' : '✗ accepted'}`);
  if (!forged) fail('a key-service policy was accepted under a signer that did not sign it');
}
console.log('✓ verify-aims-statement');
