// The estate's issuance chain as the builder stages it (Ring 0 spec 465 §6.2.3): key A and its caller, the standing
// wire, the three private Workers' settings, and what the operator's host is given. Every plan here is checked
// against the parser of the part that will read it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ESTATE_ISSUANCE_STEPS, ESTATE_ISSUANCE_STEP_EFFECTS, ISSUANCE_CUSTODY, authorityConfigOf, defaultMailboxAudience, issuanceRecordFile, issuanceWorkerConfigs, issuanceWorkerFiles,
  issuanceWorkerNames, listenerIssuerKeys, mailboxGatewayConfig, mailboxHomeDelta, emailCredentialDeclared, mailboxReceiptVars, mailboxWorkerConfig, parseIssuanceRecord, stageServiceBinding, standingWork, stationAuthorityOf, stationCallerWindow, typesExport,
  STANDING_RENEW_SECONDS, type EstateIssuanceRecord, type IssuanceFacts, type IssuanceWorkerFacts,
} from './estate-issuance-steps.mts';
import { issuerHostPlan, parseOperatorIssuerPins } from './estate-issuer-steps.mts';
import { APPROVER_SIGNING_PURPOSES, approverGrant, commands, ensureIssuanceApprover, issuanceApproverNames, mintEstateToken, statusKeyNames, type KmsState } from './kms.mts';
import { HOSTED_STEPS, OWN_STEPS } from './plan.mts';
import { loadTown } from './town.mts';
import { wranglerVars } from '../estate-shape.mts';
import { authorityConfig } from '../../apps/agent-runtime/src/evidence/authority.ts';
import { estateEvidencePins } from '../../apps/agent-runtime/src/evidence/estate-evidence-broker.ts';
import { buildIssuanceStanding, parseIssuanceStanding, standingPinsOf } from '../../apps/agent-runtime/src/evidence/issuance-standing.ts';
import { estateCredentialRowsAt } from '../../apps/agent-runtime/src/estate-credential-types.ts';
import { mailboxReceiptPins } from '../../apps/agent-runtime/src/estate-mailbox-receipt.ts';
import { estateIssuerFacet } from '../../apps/shared/src/estate-issuer.ts';
import { estateIssuerCredentialTypes } from '../../apps/shared/src/estate-issuer-names.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const hex = (c: string, n = 40) => '0x' + c.repeat(n);
const sha = (c: string) => c.repeat(64);
const jwk = (c: string) => ({ kty: 'EC' as const, crv: 'P-256' as const, x: c.repeat(43), y: 'y'.repeat(43) });
const ESTATE = 'hope', HOME = 'https://home.hope.example', CHAIN = 3434;
const agent = hex('1'), actor = hex('2'), keyA = hex('a');
const enforcers = { delegationManager: hex('3'), digestBinding: hex('4'), allowedMethods: hex('5'), allowedTargets: hex('6'), timestamp: hex('7'), value: hex('8') };
const evidence = { issuer: 'https://issuance-evidence.example', audience: 'key-service-issuance' };
const listener = { 'es256-vc-jose': { akcsKeyId: '01a2ae10-eaa3-7821-92d7-cc25420dd26a', publicKeyJwk: jwk('a') }, 'es256-sd-jwt': { akcsKeyId: '01a2ae10-ed9f-7d81-a3f0-66fd32164125', publicKeyJwk: jwk('b') },
  revision: { akcsKeyId: '01a2ae10-f128-7ee1-8728-f17b88974107', publicKeyJwk: jwk('r') } };
const operatorJson = { observerId: 'eip155:3431798:' + hex('b'), commonsEpoch: 'ep_commons', predicate: hex('5', 64), accreditation: { uid: hex('6', 64), chainId: CHAIN }, rootDigest: hex('7', 64),
  commonsFinalityUrl: 'https://finality.commons.example', observerUrl: 'https://observer.example', townFinalityService: 'town-finality', accreditationService: 'town-accreditation',
  publication: { vpcServiceId: '11111111-2222-4333-8444-555555555555', evidence: { issuer: 'https://revision-evidence.example', audience: 'key-service-revision' }, keys: listener },
  issuance: { vpcServiceId: '99999999-2222-4333-8444-555555555555', evidence } };
const operator = parseOperatorIssuerPins(JSON.stringify(operatorJson));
const facet = (suite: 'es256-vc-jose' | 'es256-sd-jwt') => ({ suite, akcsKeyId: listener[suite].akcsKeyId, attestation: hex('9', 64),
  document: { facet: estateIssuerFacet({ homeOrigin: 'https://home.example', agent, estate: ESTATE, suite, publicKeyJwk: listener[suite].publicKeyJwk, validFrom: '2026-12-01T00:00:00.000Z' }), facetHash: hex('8', 64), signature: '0x01' } });
const issuer = { type: 'ap.estate-issuer.v1', statusMode: 'vault', agent, chainId: CHAIN, attestationRegistry: hex('d'), facets: [facet('es256-vc-jose'), facet('es256-sd-jwt')] };
const types = estateCredentialRowsAt(HOME).map((row) => ({ typeId: row.typeId, ...row.profile(HOME).pins }));
const built = buildIssuanceStanding({ issuer: agent as never, approver: keyA as never, homeOrigin: HOME, issuerKeyId: 'issuer-key:vc-jose:hope-connect-1', audience: evidence.audience, chainId: CHAIN,
  delegationManager: enforcers.delegationManager as never, enforcers: enforcers as never });
const wire = JSON.parse(JSON.stringify(built.standing, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))) as Record<string, unknown>;
const NOW = Math.floor(Date.now() / 1000);
const record: EstateIssuanceRecord = { type: 'ap.estate-issuance.v1', estate: ESTATE,
  approver: { keyId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', address: keyA, ...(() => { const n = issuanceApproverNames(ESTATE); return { keyName: n.key, purpose: n.purpose, caller: n.subject }; })() },
  callers: { validFrom: NOW - 300, expiresAt: NOW + 90 * 86_400 },
  standing: { wire, standingHash: built.standingHash, approver: built.pins.approver, validUntil: built.validUntil },
  mailbox: { publicKeyJwk: jwk('m'), audience: defaultMailboxAudience(ESTATE), signer: 'worker-key' } };
const facts: IssuanceFacts = { estate: ESTATE, homeOrigin: HOME, chainId: CHAIN, tenantId: ESTATE, enforcers, issuer, actor, types, record, evidence, issuerCallerSha256: sha('c') };
const workerFacts: IssuanceWorkerFacts = { ...facts,
  templates: { approver: readFileSync('apps/agent-runtime/wrangler.estate-approver.toml', 'utf8'), authority: readFileSync('apps/agent-runtime/wrangler.estate-authority.toml', 'utf8') },
  vault: 'hope-vault', runtime: 'hope-runtime', townFinalityService: 'town-finality', accreditationService: 'town-accreditation',
  accreditation: { uid: hex('6', 64), chainId: CHAIN, rootDigest: hex('7', 64) }, universalSignatureValidator: hex('F').replace('0X', '0x'), townEpoch: 'ep_0123456789abcdef',
  akcs: { baseUrl: 'https://kms.example', tenantId: ESTATE, protectionLevels: 'CVM_WRAPPED,CVM_DERIVED' }, approverCallerSha256: sha('d'), vpcServiceId: operatorJson.issuance.vpcServiceId, publicFetch: true };
/** A generated settings file read the way wrangler reads its `[vars]`: through the build's own scanner, as an env. */
const varsOf = (toml: string) => {
  const file = join(mkdtempSync(join(tmpdir(), 'issuance-')), 'wrangler.toml');
  writeFileSync(file, toml.replace('[vars]', '[env.x.vars]'));
  return wranglerVars(file, 'x');
};

test('the issuance steps are run by name only, each says what it changes, and each has a step in the builder’s table', () => {
  const run = readFileSync('scripts/estate-oneclick/run.mts', 'utf8');
  const listed = new Set<string>([...HOSTED_STEPS, ...OWN_STEPS.town, ...OWN_STEPS.estate, ...OWN_STEPS.finish]);
  for (const step of ESTATE_ISSUANCE_STEPS) {
    assert.match(run, new RegExp(`^  '${step}': \\{$`, 'm'), step);
    assert.ok(!listed.has(step), step + ' must not join the one-click list');
    assert.ok(ESTATE_ISSUANCE_STEP_EFFECTS[step].reads && ESTATE_ISSUANCE_STEP_EFFECTS[step].changes, step);
  }
  const added = run.slice(run.indexOf("'issuance-approver': {"), run.indexOf('  accredit: {'));
  assert.doesNotMatch(added, /loadTown\(/);
  // A step that reads the chain reads it with readContract only (ADR-0012).
  assert.doesNotMatch(readFileSync('scripts/lib/standing-chain.mts', 'utf8'), /getLogs|eth_getLogs/);
});

test('the issuer over the listener’s keys: the facets are built from the pinned public keys, and the shared key service is never asked', () => {
  const l = listenerIssuerKeys(operator);
  assert.deepEqual(l.keys, { 'es256-vc-jose': listener['es256-vc-jose'].akcsKeyId, 'es256-sd-jwt': listener['es256-sd-jwt'].akcsKeyId });
  const jose = estateIssuerFacet({ homeOrigin: 'https://home.example', agent, estate: ESTATE, suite: 'es256-vc-jose', publicKeyJwk: l.jwks['es256-vc-jose'], validFrom: '2026-12-01T00:00:00.000Z' });
  assert.deepEqual(jose.credentialTypes, [...estateIssuerCredentialTypes(undefined)['es256-vc-jose']]);
  assert.equal(jose.keyId, 'issuer-key:vc-jose:hope-connect-1');
  // In the builder: with the operator's pins the step takes the listener branch before any key-service ceremony,
  // declares status mode vault, and sets no bootstrap caller.
  const run = readFileSync('scripts/estate-oneclick/run.mts', 'utf8');
  const step = run.slice(run.indexOf('  issuer: {'), run.indexOf("  'issuer-types': {"));
  assert.ok(step.indexOf('if (listener) {') > 0 && step.indexOf('if (listener) {') < step.indexOf('ensureIssuerVault('));
  assert.match(step, /const vaultMode = direct \|\| !!listener/);
  assert.match(step, /vaultMode \? \{ statusMode: 'vault' as const \} : \{\}/);
  assert.match(step, /issuer\.statusMode === 'bootstrap' && work\.includes\('token'\)/);
});

test('key A: one key under its own purpose, one caller allowed that purpose and EIP712 only', () => {
  const k = loadTown('faithchain').kms;
  const n = issuanceApproverNames(ESTATE);
  assert.deepEqual(n, { key: 'hope-issuance-approver', purpose: 'issuance-approver:hope', subject: 'hope-issuance-approver' });
  const c = commands(k, ESTATE);
  assert.match(c.createApproverKey, /create-key --tenant-id hope --name hope-issuance-approver --kind SIGNING --purpose issuance-approver:hope /);
  assert.doesNotMatch(c.createApproverKey, /--algorithm/, 'a secp256k1 signing key, as the relay and interactions keys are');
  assert.match(c.bindApprover, /--subject hope-issuance-approver .*--operations status,key-read,key-public-key,key-sign --purposes issuance-approver:hope .*--signing-purposes EIP712 /);
  assert.equal(APPROVER_SIGNING_PURPOSES, 'EIP712');
  assert.ok(statusKeyNames(ESTATE).includes(n.key));
  const st = (approverPurposes: string[] | null, bound = true): KmsState => ({ tenant: true, callers: bound ? [n.subject] : [], keys: {}, approverPurposes });
  assert.equal(approverGrant(st(['EIP712']), ESTATE, false), 'current');
  assert.equal(approverGrant(st(['EIP712', 'RAW_32_BYTE_DIGEST']), ESTATE, false), 'wrong');
  assert.equal(approverGrant(st(null), ESTATE, false), 'unknown', 'a key service that does not say is not taken as said');
  assert.equal(approverGrant(st(null), ESTATE, true), 'current');
  assert.equal(approverGrant(st(null, false), ESTATE, false), 'unbound');
});

test('issuance-approver makes the key and the caller once, and a caller with more than EIP712 is refused a token', () => {
  const k = loadTown('faithchain').kms;
  const label = 'estate-' + 'a'.repeat(32);
  const n = issuanceApproverNames(ESTATE);
  const state = { callers: ['hope-vault', 'hope-runtime'], keys: {} as Record<string, string>, purposes: null as string[] | null };
  const ran: string[] = [];
  const run = (script: string) => {
    if (/ status 2>/.test(script)) return `KMS ${JSON.stringify({ tenant: true, label, issuerPurposes: null, approverPurposes: state.purposes, callers: state.callers, keys: state.keys, runtime: null })}`;
    ran.push(script.includes('create-key') ? 'create-key' : script.includes('bind-caller') ? 'bind-caller' : script.includes('mint-token') ? 'mint' : 'other');
    if (script.includes('create-key')) state.keys[n.key] = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    if (script.includes('bind-caller')) { state.callers.push(n.subject); state.purposes = ['EIP712']; }
    return script.includes('mint-token') ? 'aaa.bbb.ccc' : '';
  };
  assert.equal(ensureIssuanceApprover(run, k, ESTATE, label), 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  assert.deepEqual(ran, ['create-key', 'bind-caller']);
  assert.equal(ensureIssuanceApprover(run, k, ESTATE, label), 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  assert.deepEqual(ran, ['create-key', 'bind-caller'], 'a second run creates nothing');
  assert.equal(mintEstateToken(run, k, ESTATE, label, n.subject), 'aaa.bbb.ccc');
  state.purposes = ['EIP712', 'ERC4337_USER_OPERATION'];
  assert.throws(() => mintEstateToken(run, k, ESTATE, label, n.subject), /only the EIP712 signing purpose/);
  assert.throws(() => ensureIssuanceApprover(run, k, ESTATE, label), /exactly the signing purpose EIP712/);
  assert.throws(() => ensureIssuanceApprover(run, k, ESTATE, 'estate-' + 'b'.repeat(32)), /did not confirm this estate request/);
});

test('issuance-standing keeps a wire with more than 7 days left and replaces one that is short, expired or for another key', () => {
  const until = record.standing!.validUntil;
  const want = { approver: keyA, issuer: agent };
  assert.equal(standingWork({ type: 'ap.estate-issuance.v1', estate: ESTATE }, NOW, want).act, 'issue');
  const kept = standingWork(record, NOW, want);
  assert.equal(kept.act, 'keep');
  assert.match(kept.why, new RegExp(new Date(until * 1000).toISOString().replace(/[.]/g, '\\.')), 'the expiry is said');
  assert.equal(standingWork(record, until - STANDING_RENEW_SECONDS - 1, want).act, 'keep');
  assert.equal(standingWork(record, until - STANDING_RENEW_SECONDS, want).act, 'issue');
  assert.equal(standingWork(record, until + 1, want).act, 'issue');
  // A wire is kept only while it covers exactly the types the estate issues: a new type is a new wire.
  const covered = types.map((t) => ({ credentialTypeDigest: t.definitionDigest, policyDigest: t.policyDigest }));
  assert.equal(standingWork(record, NOW, { ...want, types: covered }).act, 'keep');
  assert.equal(standingWork(record, NOW, { ...want, types: [...covered, { credentialTypeDigest: sha('1'), policyDigest: sha('2') }] }).act, 'issue');
  assert.equal(standingWork(record, NOW, { ...want, types: covered.slice(1) }).act, 'issue');
  assert.equal(standingWork(record, NOW, { approver: hex('c'), issuer: agent }).act, 'issue');
  assert.equal(standingWork(record, NOW, { approver: keyA, issuer: hex('c') }).act, 'issue');
  // What the record keeps is what the approver Worker parses, and its pins are the ones every party is given.
  assert.deepEqual(standingPinsOf(parseIssuanceStanding(JSON.stringify(record.standing!.wire))), { standingHash: built.standingHash, approver: keyA });
});

test('one configuration is accepted by the authority and the approver, and names both credential types under the standing wire', () => {
  const config = authorityConfigOf(facts);
  const parsed = authorityConfig.parse(structuredClone(config));
  assert.equal(parsed.facets.length, 2);
  assert.deepEqual(parsed.facets.map((f) => f.credentialType), estateCredentialRowsAt(HOME).map((r) => r.typeId));
  for (const f of parsed.facets) {
    assert.equal(f.keyId, 'issuer-key:vc-jose:hope-connect-1');
    assert.equal(f.akcsKeyId, listener['es256-vc-jose'].akcsKeyId, 'the issuing key is the listener’s');
    assert.deepEqual(f.standing, { standingHash: built.standingHash, approver: keyA });
    assert.equal(f.actor, actor);
  }
  assert.deepEqual(config.callers, [{ role: 'issuer', actor, tokenHash: '0x' + sha('c'), validFrom: record.callers!.validFrom, expiresAt: record.callers!.expiresAt }]);
  assert.equal(config.audience, evidence.audience, 'the audience the standing wire names');
  // Three separate addresses, a declared issuer, a recorded key and wire: each is required, none is guessed.
  assert.throws(() => authorityConfigOf({ ...facts, actor: agent }), /three addresses/);
  assert.throws(() => authorityConfigOf({ ...facts, actor: keyA }), /three addresses/);
  assert.throws(() => authorityConfigOf({ ...facts, actor: '' }), /no issuer actor/);
  assert.throws(() => authorityConfigOf({ ...facts, issuer: null }), /run the issuer step first/);
  assert.throws(() => authorityConfigOf({ ...facts, record: { ...record, approver: undefined } }), /run issuance-approver first/);
  assert.throws(() => authorityConfigOf({ ...facts, record: { ...record, standing: undefined } }), /run issuance-standing first/);
  assert.throws(() => authorityConfigOf({ ...facts, record: { ...record, standing: { ...record.standing!, approver: hex('c') } } }), /run issuance-standing first/);
  assert.throws(() => authorityConfigOf({ ...facts, enforcers: { ...enforcers, digestBinding: '' } }), /DIGEST_BINDING_/);
  const old = structuredClone(issuer);
  old.facets[0]!.document.facet.credentialTypes = old.facets[0]!.document.facet.credentialTypes!.slice(0, 2);
  assert.throws(() => authorityConfigOf({ ...facts, issuer: old }), /run issuer-types first/);
});

test('issuance-workers: both settings files come whole from the templates, hold no secret, and each part parses its own', () => {
  const out = issuanceWorkerConfigs(workerFacts);
  assert.deepEqual(out.names, issuanceWorkerNames(ESTATE));
  for (const text of [out.approver, out.authority]) {
    assert.doesNotMatch(text, /replace-|00000000-0000-0000-0000-000000000000/);
    assert.doesNotMatch(text, /Bearer |eyJ[A-Za-z0-9_-]{10,}\.|"d"\s*:/);
    assert.match(text, /^workers_dev = false$/m);
    assert.match(text, /^routes = \[\]$/m);
    assert.match(text, /^compatibility_flags = \["nodejs_compat", "global_fetch_strictly_public"\]$/m);
  }
  assert.match(out.approver, /^name = "hope-issuance-approver"$/m);
  assert.match(out.approver, /binding = "ESTATE_MEMBERSHIP_HOST"\nservice = "hope-vault"\nentrypoint = "EstateMembershipHost"/);
  assert.match(out.approver, /binding = "MEMBERSHIP_ACCREDITATION"\nservice = "town-accreditation"/);
  assert.match(out.authority, /^name = "hope-issuance-authority"$/m);
  assert.match(out.authority, /binding = "ESTATE_APPROVER"\nservice = "hope-issuance-approver"/);
  assert.match(out.authority, /binding = "BROKER_VPC"\nservice_id = "99999999-2222-4333-8444-555555555555"/);
  const a = varsOf(out.approver), b = varsOf(out.authority);
  assert.equal(a.AUTHORITY_CONFIG, b.AUTHORITY_CONFIG, 'one configuration, given to both');
  authorityConfig.parse(JSON.parse(a.AUTHORITY_CONFIG!));
  assert.deepEqual(standingPinsOf(parseIssuanceStanding(a.ISSUANCE_STANDING)), { standingHash: built.standingHash, approver: keyA });
  assert.deepEqual(JSON.parse(a.APPROVER_CALLER!), { tokenHash: '0x' + sha('d'), validFrom: record.callers!.validFrom, expiresAt: record.callers!.expiresAt });
  assert.deepEqual(JSON.parse(a.ACCREDITATION!), { uid: hex('6', 64), chainId: CHAIN, rootDigest: hex('7', 64) });
  assert.equal(JSON.parse(a.ISSUER!).statusMode, 'vault');
  assert.equal(a.AKCS_APPROVER_KEY_ID, record.approver!.keyId);
  assert.equal(b.BROKER_STATION, 'estate');
  assert.equal(b.AKCS_APPROVER_KEY_ID, undefined, 'the authority holds no key-service setting');
  // The mailbox receipt key is pinned on both, exactly as the verifier reads it.
  for (const v of [a, b]) assert.deepEqual(mailboxReceiptPins(v)?.audience, defaultMailboxAudience(ESTATE));
  assert.deepEqual(mailboxReceiptPins(a), mailboxReceiptPins(mailboxReceiptVars(ESTATE, HOME, record)));
  // The secrets are names of custody entries, one chain reader per Worker, and never the runtime's.
  assert.deepEqual(out.secrets.approver.map(([s]) => s), ['RPC_URL', 'ESTATE_MEMBERSHIP_HOST_TOKEN', 'AKCS_APPROVER_TOKEN']);
  assert.deepEqual(out.secrets.authority.map(([s]) => s), ['RPC_URL', 'APPROVER_TOKEN', 'BROKER_CALLER']);
  assert.notEqual(out.secrets.approver[0]![1], out.secrets.authority[0]![1]);
  assert.ok(![...out.secrets.approver, ...out.secrets.authority].some(([, kept]) => (kept as string) === 'RPC_URL'));
  assert.deepEqual(out.runtimeBinding, { binding: 'ESTATE_CREDENTIAL_EVIDENCE', service: 'hope-issuance-authority' });
  // Refused: one token for two callers, a bootstrap issuer, a missing VPC service, a town with no epoch.
  assert.throws(() => issuanceWorkerConfigs({ ...workerFacts, approverCallerSha256: facts.issuerCallerSha256 }), /two tokens/);
  assert.throws(() => issuanceWorkerConfigs({ ...workerFacts, issuer: { ...issuer, statusMode: 'bootstrap' } }), /run issuer-host first/);
  assert.throws(() => issuanceWorkerConfigs({ ...workerFacts, vpcServiceId: '' }), /issuance\.vpcServiceId/);
  assert.throws(() => issuanceWorkerConfigs({ ...workerFacts, townEpoch: '' }), /town epoch/);
  assert.throws(() => issuanceWorkerConfigs({ ...workerFacts, accreditationService: 'town-finality' }), /distinct/);
  // Without a mailbox key no receipt pin is written: the email row is then refused by every layer.
  const bare = issuanceWorkerConfigs({ ...workerFacts, record: { ...record, mailbox: undefined } });
  assert.doesNotMatch(bare.approver + bare.authority, /MAILBOX_RECEIPT_/);
});

test('the mailbox challenge Worker: private, its receipt key public in its settings, and every consumer pins the same four values', () => {
  const text = mailboxWorkerConfig({ estate: ESTATE, homeOrigin: HOME, emailFrom: 'signin@mail.hope.example', brand: 'Hope', audience: defaultMailboxAudience(ESTATE), publicKeyJwk: jwk('m') });
  assert.match(text, /^name = "hope-mailbox-challenge"$/m);
  assert.match(text, /^workers_dev = false$/m);
  assert.match(text, /\[\[send_email\]\]\nname = "SEND_EMAIL"/);
  assert.match(text, /class_name = "MailboxChallengeDO"[\s\S]*class_name = "MailboxReceiptLedgerDO"/);
  const v = varsOf(text);
  assert.deepEqual({ estate: v.MAILBOX_ESTATE, origin: v.MAILBOX_ORIGIN, audience: v.MAILBOX_AUDIENCE, signer: v.MAILBOX_RECEIPT_SIGNER }, { estate: ESTATE, origin: HOME, audience: 'urn:ap:estate-issuance:hope', signer: 'worker-key' });
  assert.deepEqual(JSON.parse(v.MAILBOX_RECEIPT_JWK!), jwk('m'));
  assert.doesNotMatch(text, /PRIVATE|COMMITMENT|"d"/, 'its two secrets are in no file');
  const pins = mailboxReceiptVars(ESTATE, HOME, record);
  assert.deepEqual(Object.keys(pins), ['MAILBOX_RECEIPT_JWK', 'MAILBOX_RECEIPT_ESTATE', 'MAILBOX_RECEIPT_ORIGIN', 'MAILBOX_RECEIPT_AUDIENCE']);
  assert.equal(pins.MAILBOX_RECEIPT_JWK, v.MAILBOX_RECEIPT_JWK);
  assert.throws(() => mailboxReceiptVars(ESTATE, HOME, { ...record, mailbox: undefined }), /run mailbox-challenge first/);
  assert.throws(() => mailboxWorkerConfig({ estate: ESTATE, homeOrigin: HOME, emailFrom: 'not-an-address', brand: 'Hope', audience: 'a', publicKeyJwk: jwk('m') }));
  assert.throws(() => mailboxWorkerConfig({ estate: ESTATE, homeOrigin: HOME, emailFrom: 'a@b.example', brand: 'Hope', audience: 'a', publicKeyJwk: { ...jwk('m'), d: 'x' } as never }));
});

test('a service binding is staged once in the estate’s own block, and one that names another service stops the build', () => {
  const toml = '[env.hope]\nname = "hope-runtime"\n\n[env.hope.vars]\nA = "1"\n\n[env.other]\nname = "other-runtime"\n';
  const once = stageServiceBinding(toml, ESTATE, 'ESTATE_CREDENTIAL_EVIDENCE', 'hope-issuance-authority');
  assert.match(once, /\[\[env\.hope\.services\]\]\nbinding = "ESTATE_CREDENTIAL_EVIDENCE"\nservice = "hope-issuance-authority"\n$/);
  assert.equal(stageServiceBinding(once, ESTATE, 'ESTATE_CREDENTIAL_EVIDENCE', 'hope-issuance-authority'), once);
  assert.throws(() => stageServiceBinding(once, ESTATE, 'ESTATE_CREDENTIAL_EVIDENCE', 'another-authority'), /already binds/);
  assert.throws(() => stageServiceBinding(toml, ESTATE, 'lower', 'x'));
});

test('types-export prints the definition digests the code checks at issuance, one per credential type', () => {
  const out = typesExport(types);
  assert.deepEqual(out, estateCredentialRowsAt(HOME).map((row) => ({ credentialType: row.typeId, definition: row.profile(HOME).pins.definitionDigest })));
  assert.deepEqual(out.map((t) => t.credentialType), ['urn:ap:EstateMembership', 'urn:ap:EstateEmailVerified']);
  for (const t of out) assert.match(t.definition, /^0x[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(out[0]!), ['credentialType', 'definition']);
  // The digest is the Home origin's: another estate's file is another file.
  assert.notDeepEqual(typesExport(estateCredentialRowsAt('https://home.other.example').map((row) => ({ typeId: row.typeId, ...row.profile('https://home.other.example').pins }))), out);
});

test('issuer-pins: the authority block is the station’s own shape, and what the operator did not pin is a named hole', () => {
  const managed = { keyUrl: 'https://vault.example/keys/evidence/1', clientId: 'client', publicKeyJwk: jwk('e') };
  const full = stationAuthorityOf(facts, { issuance: { ...operatorJson.issuance, baseUrl: 'https://listener.example', evidence: { ...evidence, managed } }, townFinalityUrl: 'https://finality.town.example', townEpoch: 'ep_0123456789abcdef' }, sha('f'));
  const parsed = estateEvidencePins.parse(structuredClone(full.authority.pins));
  assert.equal(parsed.subject, agent);
  assert.equal(parsed.actor, actor);
  assert.deepEqual(parsed.standing, { standingHash: built.standingHash, approver: keyA });
  assert.deepEqual(parsed.types.map((t) => t.akcsKeyId), [listener['es256-vc-jose'].akcsKeyId, listener['es256-vc-jose'].akcsKeyId]);
  assert.deepEqual(parsed.mailbox, { publicKeyJwk: jwk('m'), audience: defaultMailboxAudience(ESTATE) });
  assert.deepEqual(full.authority.chain, { finalityUrl: 'https://finality.town.example', epoch: 'ep_0123456789abcdef' });
  // The host's processes compare a caller's window with Date.now(): milliseconds there, seconds in the record.
  assert.deepEqual(full.caller, { role: 'issue', tokenHash: sha('f'), validFrom: record.callers!.validFrom * 1000, expiresAt: record.callers!.expiresAt * 1000 });
  assert.ok((full.caller as { validFrom: number }).validFrom <= NOW * 1000 && (full.caller as { expiresAt: number }).expiresAt > NOW * 1000);
  assert.throws(() => stationCallerWindow({ validFrom: NOW * 1000, expiresAt: (NOW + 60) * 1000 }), /Unix seconds/);
  assert.deepEqual(full.placeholders, ['workload']);
  const bare = stationAuthorityOf(facts, { issuance: operatorJson.issuance }, undefined);
  assert.deepEqual(bare.placeholders, ['pins.baseUrl', 'pins.evidence.managed', 'workload', 'chain.finalityUrl', 'callers.json']);
  assert.match(String(bare.authority.pins.baseUrl), /^<.*>$/);
  // The publication blocks are the issuer host plan's, with the approver's token the build minted.
  const plan = issuerHostPlan({ estate: ESTATE, estateName: 'Hope', homeOrigin: HOME, chainId: CHAIN, descriptorEpoch: 'ep_0123456789abcdef', resolver: hex('2'), entryPoint: hex('e'), issuer, operator,
    tokens: { callerSha256: sha('a'), operatorSha256: sha('b'), senderSha256: sha('c'), publicationSha256: sha('d'), approverSha256: sha('e') }, vault: 'hope-vault', runtime: 'hope-runtime' });
  assert.equal(plan.hostPins.approverSha256, sha('e'));
  assert.equal(plan.station.publication.pins.keyId, listener.revision.akcsKeyId);
  assert.throws(() => issuerHostPlan({ estate: ESTATE, estateName: 'Hope', homeOrigin: HOME, chainId: CHAIN, descriptorEpoch: 'ep_0123456789abcdef', resolver: hex('2'), entryPoint: hex('e'), issuer, operator,
    tokens: { callerSha256: sha('a'), operatorSha256: sha('b'), senderSha256: sha('c'), publicationSha256: sha('d') }, vault: 'hope-vault', runtime: 'hope-runtime' }), /no approver token digest/);
});

test('the operator’s pins take the issue path and the mailbox, mark their stand-ins, and stay closed', () => {
  const p = parseOperatorIssuerPins(JSON.stringify({ ...operatorJson, mailbox: { emailFrom: 'signin@mail.hope.example' }, townFinalityUrl: 'https://finality.town.example', placeholders: ['rootDigest', 'issuance.vpcServiceId'] }));
  assert.equal(p.approverSha256, undefined);
  assert.deepEqual(p.placeholders, ['rootDigest', 'issuance.vpcServiceId']);
  for (const bad of [{ issuance: { ...operatorJson.issuance, vpcServiceId: 'x' } }, { issuance: { ...operatorJson.issuance, token: 't' } }, { issuance: { ...operatorJson.issuance, actor: hex('A') } },
    { issuance: { ...operatorJson.issuance, evidence: { issuer: 'http://x.example', audience: 'a' } } }, { issuance: { ...operatorJson.issuance, evidence: { ...evidence, managed: { keyUrl: 'k', clientId: 'c', publicKeyJwk: { ...jwk('e'), d: 'private' } } } } },
    { issuance: { ...operatorJson.issuance, issuerCallerSha256: 'x' } }, { mailbox: { emailFrom: 'nobody' } }, { mailbox: { emailFrom: 'a@b.example', key: 'k' } }, { townFinalityUrl: 'http://finality.example' }, { placeholders: 'all' }])
    assert.throws(() => parseOperatorIssuerPins(JSON.stringify({ ...operatorJson, ...bad })), undefined, JSON.stringify(bad));
});

test('the issuance record is public: it holds key A’s address, the wire and the receipt key’s public half, and nothing secret', () => {
  assert.equal(issuanceRecordFile(ESTATE), 'estates/hope.issuance.json');
  assert.deepEqual(parseIssuanceRecord(undefined, ESTATE), { type: 'ap.estate-issuance.v1', estate: ESTATE });
  assert.deepEqual(parseIssuanceRecord(JSON.stringify(record), ESTATE), record);
  assert.throws(() => parseIssuanceRecord(JSON.stringify(record), 'other'), /another estate/);
  assert.throws(() => parseIssuanceRecord(JSON.stringify({ ...record, token: 't' }), ESTATE), /another shape/);
  assert.throws(() => parseIssuanceRecord(JSON.stringify({ ...record, mailbox: { ...record.mailbox, publicKeyJwk: { ...jwk('m'), d: 'private' } } }), ESTATE));
  assert.throws(() => parseIssuanceRecord(JSON.stringify({ ...record, approver: { ...record.approver, address: 'x' } }), ESTATE), /approver is malformed/);
  // The files and the custody entries have one name each, by estate.
  assert.deepEqual(issuanceWorkerFiles(ESTATE), { approver: 'apps/agent-runtime/wrangler.hope-issuance-approver.toml', authority: 'apps/agent-runtime/wrangler.hope-issuance-authority.toml', mailbox: 'apps/agent-runtime/wrangler.hope-mailbox-challenge.toml', mailboxGateway: 'apps/agent-runtime/wrangler.hope-mailbox-gateway.toml' });
  assert.equal(new Set(Object.values(ISSUANCE_CUSTODY)).size, Object.keys(ISSUANCE_CUSTODY).length);
});

test('a Home outside Cloudflare reaches the mailbox challenge through a gateway that holds no key and no mail binding', () => {
  const toml = mailboxGatewayConfig(ESTATE, 'a'.repeat(64));
  assert.match(toml, /name = "hope-mailbox-gateway"[\s\S]*workers_dev = true[\s\S]*service = "hope-mailbox-challenge"/);
  assert.doesNotMatch(toml, /send_email|durable_objects|MAILBOX_COMMITMENT_KEY|PRIVATE/);
  assert.throws(() => mailboxGatewayConfig(ESTATE, 'token'), /digest/);
});

test('the Home’s part of the mailbox challenge is one declared change: the binding and the four pins, and nothing else', () => {
  const delta = mailboxHomeDelta(ESTATE, HOME, record);
  assert.deepEqual(Object.keys(delta), ['addVars', 'addBindings']);
  assert.deepEqual(delta.addVars, mailboxReceiptVars(ESTATE, HOME, record));
  assert.deepEqual(delta.addBindings, [{ name: 'MAILBOX_CHALLENGE', type: 'service', service: issuanceWorkerNames(ESTATE).mailbox }]);
  assert.throws(() => mailboxHomeDelta(ESTATE, HOME, { ...record, mailbox: undefined }), /run mailbox-challenge first/);
  // The email switch travels with the binding: declared `true` unless the declaration already says, and an explicit
  // `false` is kept. A Home with the binding and no switch would join the federation's member beside the estate's.
  assert.deepEqual(emailCredentialDeclared(undefined), { vars: { ESTATE_EMAIL_CREDENTIAL: 'true' }, changed: true });
  assert.deepEqual(emailCredentialDeclared({ FEDERATED_PROTECTED_NAMING: 'false' }), { vars: { FEDERATED_PROTECTED_NAMING: 'false', ESTATE_EMAIL_CREDENTIAL: 'true' }, changed: true });
  assert.deepEqual(emailCredentialDeclared({ ESTATE_EMAIL_CREDENTIAL: 'false' }), { vars: { ESTATE_EMAIL_CREDENTIAL: 'false' }, changed: false });
  assert.equal(emailCredentialDeclared({ ESTATE_EMAIL_CREDENTIAL: 'true' }).changed, false);
  assert.deepEqual(mailboxHomeDelta(ESTATE, HOME, record, { ESTATE_EMAIL_CREDENTIAL: 'true' }).addVars, { ...mailboxReceiptVars(ESTATE, HOME, record), ESTATE_EMAIL_CREDENTIAL: 'true' });
  assert.deepEqual(mailboxHomeDelta(ESTATE, HOME, record, { ESTATE_EMAIL_CREDENTIAL: 'false', FEDERATED_PROTECTED_NAMING: 'false' }).addVars, mailboxReceiptVars(ESTATE, HOME, record));
  assert.match(readFileSync('scripts/estate-oneclick/run.mts', 'utf8'), /emailCredentialDeclared\(decl\(\)\.releaseBindings\?\.home\?\.vars/);
  // The step says the Home's state before it deploys anything, and a staged Home is never rebuilt by it.
  const run = readFileSync('scripts/estate-oneclick/run.mts', 'utf8');
  const step = run.slice(run.indexOf("  'mailbox-challenge': {"), run.indexOf("  'issuance-workers': {"));
  assert.ok(step.indexOf('the custody file has no Home signing key') < step.indexOf('deployPrivateWorker('));
  assert.ok(step.indexOf('if (homeStaged) {') > 0 && step.indexOf('if (homeStaged) {') < step.indexOf('await steps.home!.run()'));
});

test('a heading comment for the next estate is not read as part of this estate\'s last binding', () => {
  const toml = '[env.hope]\nname = "hope-runtime"\n\n[env.hope.vars]\nESTATE_ID = "hope"\n';
  const bound = stageServiceBinding(toml, 'hope', 'TOWN_FINALITY', 'town-finality');
  const followed = bound + '\n# ── blue — stamped\n# another line\n[env.blue]\nname = "blue-runtime"\n';
  assert.equal(stageServiceBinding(followed, 'hope', 'TOWN_FINALITY', 'town-finality'), followed);
  assert.throws(() => stageServiceBinding(followed, 'hope', 'TOWN_FINALITY', 'other-finality'), /already binds/);
});
