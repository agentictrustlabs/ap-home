// Spec 470 T25. Real local factory and verifier. Simulate the trusted broker
// after the email and Google challenges, the encrypted record store and resource consent.
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { createWalletClient, http, sha256, stringToHex, toHex, type Hex } from 'viem';
import { foundry } from 'viem/chains';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { buildMessage } from '@agenticprimitives/connect-auth/siwe';
import { LocalAesProvider } from '@agenticprimitives/key-custody';
import type { SealedEnvelope } from '@agenticprimitives/vault';
import { personHomeAt, personProfileDigest, type PersonCommand } from '@ap-home/shared/person-access';
import { issueVcJwt, verifyVcJwt } from '@agenticprimitives/verifiable-credentials';
import { privateRecord, type PrivateAgentAction, type PrivateAgentLogin } from '@ap-home/shared/private-agent';
import { createPrivateAgentGate, type PrivateAgentPorts } from '../src/private-agent-gate.js';
import { privateAgentVault } from '../src/private-agent-vault.js';
import { privateAgentCustodian } from '../src/private-agent-custodian.js';
import { realChainEnv } from './helpers/audit-store.js';
import { openEmailHome } from './private-agent-home.js';
import { testMembershipSql } from './organization-member-sql.js';

// Only this opt-in suite imports the synthetic Anvil Home. Load the same
// module for the gate and the grant schemas, including their closed-over policy.
vi.mock('@ap-home/shared/person-access', async load => process.env.AP_ISSUER_CORE
  ? import('../../shared/src/person-access.ts?anvil-home')
  : load());

const core = process.env.AP_ISSUER_CORE;
const load = (file: string) => import(/* @vite-ignore */ pathToFileURL(resolve(core!, file)).href);
const lower = (v: string) => v.toLowerCase() as Hex;
const random = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
const address = () => lower(privateKeyToAccount(generatePrivateKey()).address);

// The issuer is synthetic. This checks exact VC preservation across deployment,
// independently of any estate eligibility, status or trust policy.
async function eventCredential(subject: string, now: number) {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const type = 'https://event.example/Registration', subjectAgent = address();
  const issuer = 'did:web:event.example:a:' + subjectAgent;
  const facet = { subjectAgent, keyId: 'issue', suite: 'es256-vc-jose',
    publicKeyJwk: { ...await crypto.subtle.exportKey('jwk', keys.publicKey) }, credentialTypes: [type] };
  const body = await issueVcJwt({
    '@context': ['https://www.w3.org/ns/credentials/v2'], type: ['VerifiableCredential', type],
    issuer, validFrom: new Date(now * 1000).toISOString(), credentialSubject: { id: subject },
  }, { facet, signer: { alg: 'ES256', sign: async bytes => new Uint8Array(await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, bytes as BufferSource)) } });
  return { body, verify: (jwt: string, at: number) => verifyVcJwt(jwt, {
    expectedIssuerDid: issuer, resolveFacet: async () => ({ ok: true, facet }), nowMs: at * 1000,
  }) };
}

it.runIf(core)('reconnects reserved people, honors withdrawal and preserves sealed records when deployment ends private access', async () => {
  const { startLocalChain, softPasskey } = await load('packages/chain-state-viem/test/integration/local-chain.ts');
  const { guardNetwork } = await load('packages/chain-state-viem/test/integration/network-guard.ts');
  const { holderPolicy } = await load('packages/chain-state-viem/test/integration/holder-policy.ts');
  const { AgentAccountClient } = await load('packages/agent-account/dist/index.js');
  const { createPrivateHomeReader } = await load('specs/fixtures/470-private-home-reader.ts');
  const audit = await realChainEnv();
  const chain = await startLocalChain();
  const { pins: { chainId, rpcUrl }, factory, entryPoint, client } = chain;
  const guard = guardNetwork(rpcUrl);
  const fetchRpc = globalThis.fetch;
  let rpcReads = 0, writes = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).replace(/\/$/, '') === rpcUrl.replace(/\/$/, '') && typeof init?.body === 'string') {
      for (const { method } of [JSON.parse(init.body)].flat()) {
        if (method === 'eth_sendTransaction' || method === 'eth_sendRawTransaction' || method === 'eth_sendUserOperation') writes++;
        else rpcReads++;
      }
    }
    return fetchRpc(url, init);
  };
  const db = new DatabaseSync(':memory:');
  try {
    const manager = await chain.deployDelegationManager();
    const account = new AgentAccountClient({ chainId, rpcUrl, factory, entryPoint });
    const agreementDigest = random();
    const reader = createPrivateHomeReader({ ...await holderPolicy(chain), manager, client, account, agreementDigest });
    const root = generatePrivateKey(), rows = new Map<string, SealedEnvelope>();
    const vault = privateAgentVault(chainId, {
      async readSealed(owner, resource) { return rows.get(owner + '/' + resource) ?? null; },
      async createOrRead(owner, resource, sealed) {
        const key = owner + '/' + resource;
        if (!rows.has(key)) rows.set(key, sealed);
        return rows.get(key)!;
      },
    }, new LocalAesProvider({ sessionSecretHex: random().slice(2) }));
    // Minimal create-only adapter over the actual sealed owner vault. Only
    // record IDs are indexed here. The Vault suite covers edits and deletion.
    const listNotes = { action: 'list', kind: 'note' } as const;
    const emptyNotes = { ...listNotes, records: [] };
    const ids = new Map<Hex, string[]>();
    vault.personal = async (owner, ref, expires, cmd) => {
      const { action, kind } = cmd;
      if (expires <= chain.clock.now || !rows.has('eip155:' + chainId + ':' + owner + '/private-agent:' + ref) ||
          (kind !== 'note' && kind !== 'credential')) return null;
      const scope = sha256(stringToHex(JSON.stringify([chainId, owner, ref, kind])));
      const key = (id: string) => sha256(stringToHex(scope + '/' + id));
      const known = ids.get(scope) ?? [];
      const read = async (id: string) => privateRecord.parse(await vault.read(owner, key(id)));
      if (action === 'list') {
        const records = (await Promise.all(known.map(read))).map(({ id, title, revision }) => ({ id, title, revision }));
        return { action, kind, records };
      }
      if (cmd.action === 'get') return known.includes(cmd.id) ? { action: 'get', kind, record: await read(cmd.id) } : null;
      if (cmd.action !== 'save' || cmd.record.revision !== 0 || known.includes(cmd.record.id)) return null;
      const record = privateRecord.parse({ ...cmd.record, revision: 1 });
      if (!await vault.put(owner, key(record.id), record)) return null;
      ids.set(scope, [...known, record.id]);
      return { action: 'save', kind, record };
    };
    vault.assignment = async ({ owner, enrollment, expires }) =>
      expires > chain.clock.now && rows.has('eip155:' + chainId + ':' + owner + '/private-agent:' + enrollment)
        ? { ok: true, assignment: null } : null;
    vault.profile = async ({ owner, enrollment, expires, command, authorization }) => {
      // The Vault suite checks real storage. Here, a second read-only proof
      // verifies that all four methods authorize the same exact resource.
      const plan = (await vault.read(owner, enrollment) as { plan: Parameters<PrivateAgentPorts['reader']['verify']>[0]['plan'] }).plan;
      return expires > chain.clock.now && command.op === 'record.get' &&
        await reader.verify({ plan, purpose: 'delegation-grant', digest: personProfileDigest(authorization.grant),
          wrapper: authorization.wrapper }) ? { ok: true, revision: 0, record: null } : null;
    };
    const iss = 'https://home.example', aud = 'demo-sso';
    const actual = await vi.importActual<typeof import('@ap-home/shared/person-access')>('@ap-home/shared/person-access');
    expect(actual.personHomeAt(iss, chainId)).toBeNull();
    expect(personHomeAt(iss, chainId)).toMatchObject({ iss, chainId: foundry.id, estate: 'local-test' });
    expect(personHomeAt('https://ap1.agenticprimitives.net', 3432073)?.estate).toBe('ap1-estate');
    expect(personHomeAt(iss, 3432073)).toBeNull();
    expect(personHomeAt('https://ap1.agenticprimitives.net', chainId)).toBeNull();
    const custody = { ...audit.env, A2A_CUSTODY_ROOT_KEY: root, A2A_CUSTODY_KMS_BACKEND: 'local-aes',
      A2A_ALLOW_LOCAL_MASTER_KEY: 'false', A2A_KMS_BACKEND: 'agentic-kms', A2A_RELAYER_KMS_BACKEND: 'agentic-kms' };
    // The signer checks the runtime backend settings independently.
    for (const k of ['A2A_CUSTODY_KMS_BACKEND', 'A2A_ALLOW_LOCAL_MASTER_KEY', 'A2A_KMS_BACKEND',
      'A2A_RELAYER_KMS_BACKEND'] as const) vi.stubEnv(k, custody[k]);
    vi.stubEnv('A2A_MASTER_PRIVATE_KEY', undefined);
    vi.stubEnv('A2A_ALLOW_LOCAL_ENVELOPE_KEY', 'false');
    const custodian: PrivateAgentPorts['custodian'] = subject => privateAgentCustodian(custody, subject);
    let release = true, interrupt: (() => Promise<void>) | undefined;
    const ports: PrivateAgentPorts = {
      issuer: iss, audience: aud, chainId, factory: lower(factory), manager: lower(manager.address), agreementDigest,
      enforcers: { allowedMethods: address(), allowedTargets: address(), timestamp: address() },
      sql: testMembershipSql(() => db), now: () => chain.clock.now, vault, reader, custodian,
      resource: { async displayName({ owner, actor, grant, expires }) {
        await interrupt?.();
        return release && owner !== actor && grant && expires > chain.clock.now ? 'Maya' : null;
      } },
    };
    let gate = createPrivateAgentGate(ports);
    async function email(n: number, rotation = 0): Promise<PrivateAgentLogin> {
      const hash = sha256(stringToHex('person' + n + '@example.invalid')).slice(2);
      const key = await custodian({ hash, rotation });
      const agent = lower((await account.describeAgentAccount({ salt: 0n, custodians: [key.cSub] })).address);
      return { iss, aud, chainId, agent, proof: { kind: 'email', hash, rotation, nonce: random() } };
    }
    const state = (agent: Hex) => gate.state({ iss, chainId, agent });
    const open = async (input: PrivateAgentLogin) => {
      const session = await gate.open(input);
      if (!session || session.agent !== input.agent || session.method !== input.proof.kind)
        throw Error('Sign-in rejected for ' + input.proof.kind);
      const { agent } = session;
      return { agent, act: (command: PrivateAgentAction) => gate.act({ iss, chainId, agent, session: session.session, command }),
        interact: (command: PersonCommand) => gate.interact({ iss, chainId, agent, session: session.session, command }) };
    };
    const start = await client.getBlock({ blockTag: 'latest' });
    const setupWrites = writes; // The local test manager has been deployed.
    expect(setupWrites).toBeGreaterThan(0);
    const original = await email(1);
    if (original.proof.kind !== 'email') throw Error('Unexpected method');
    await expect(privateAgentCustodian({ ...custody, AUDIT_CHAIN: undefined }, original.proof))
      .rejects.toThrow('private_custody_audit_unavailable');
    await expect(privateAgentCustodian({ ...custody, A2A_ALLOW_LOCAL_MASTER_KEY: 'true' }, original.proof))
      .rejects.toThrow('private_custody_backend_required');
    expect(await state(original.agent)).toBe('absent');
    const maya = await open(original);
    expect(audit.actions()).toEqual(['key-custody.sign']);
    expect(await state(maya.agent)).toBe('reserved');
    expect(await gate.open(original)).toBeNull();
    expect(await gate.open(await email(1, 1))).toBeNull();
    expect(await gate.open({ ...await email(2), agent: maya.agent })).toBeNull();
    // The same string as the email hash, but in the Google subject namespace.
    // Ordinary KMS derivation and the real undeployed-account reader must agree.
    const social = { iss: 'https://accounts.google.com', sub: original.proof.hash, rotation: 0 } as const;
    const socialKey = await custodian(social);
    const googleLogin = { iss, aud, chainId,
      agent: lower((await account.describeAgentAccount({ salt: 0n, custodians: [socialKey.cSub] })).address),
      proof: { kind: 'google', ...social, nonce: random() } } as const;
    expect(googleLogin.agent).not.toBe(maya.agent);
    const google = await open(googleLogin);
    expect(await state(google.agent)).toBe('reserved');
    expect(await gate.open(googleLogin)).toBeNull();
    expect(await gate.open({ ...googleLogin, agent: maya.agent, proof: { ...googleLogin.proof, nonce: random() } })).toBeNull();
    const challenge = random(), passkey = softPasskey();
    const pk = await open({ iss, aud, chainId, agent: lower((await account.describeAgentAccount({ salt: 0n, passkey })).address),
      proof: { kind: 'passkey', x: toHex(passkey.x, { size: 32 }), y: toHex(passkey.y, { size: 32 }),
        credentialIdDigest: passkey.credentialIdDigest, challenge, signature: await passkey.signDigest(challenge) } });
    const eoa = privateKeyToAccount(generatePrivateKey()), nonce = random().slice(2);
    const message = buildMessage({ domain: new URL(iss).host, uri: iss, address: eoa.address, chainId, nonce,
      statement: 'Sign in to Agentic Connect to prove you control this wallet.', issuedAt: new Date().toISOString() });
    const siwe = await open({ iss, aud, chainId, agent: lower((await account.describeAgentAccount({ salt: 0n, custodians: [eoa.address] })).address),
      proof: { kind: 'siwe-eoa', eoa: lower(eoa.address), nonce, message, signature: await eoa.signMessage({ message }) } });
    gate = createPrivateAgentGate(ports);
    expect(() => createPrivateAgentGate({ ...ports, audience: 'another-service' })).toThrow('private_agent_configuration_changed');
    expect(() => createPrivateAgentGate({ ...ports, factory: address() })).toThrow('private_agent_configuration_changed');
    expect((await open(await email(1))).agent).toBe(maya.agent);
    expect((await open({ ...googleLogin, proof: { ...googleLogin.proof, nonce: random() } })).agent).toBe(google.agent);
    const common = await email(1);
    expect((await Promise.all([gate.open(common), gate.open(common)])).filter(Boolean).length).toBe(1);
    for (const who of [maya, pk, siwe, google]) expect(await who.act(listNotes)).toEqual(emptyNotes);
    const note = { id: crypto.randomUUID(), title: 'Chairs', body: 'Bring two extra chairs.', revision: 1 };
    const profile = { op: 'record.get', recordType: 'impact-profile' } as const;
    for (const who of [maya, pk, siwe, google]) {
      expect(await who.interact(profile)).toBeNull();
      const automatic = { op: 'profile.open' } as const;
      const opened = await who.interact(automatic);
      if (who === maya || who === google) {
        expect(opened).toMatchObject({ op: automatic.op, enabled: true });
        expect(await who.interact(automatic)).toEqual(opened);
        expect(await who.interact(profile)).toEqual({ ok: true, revision: 0, record: null });
        expect(await who.interact({ op: 'profile.disable' })).toMatchObject({ enabled: false });
        expect(await who.interact({ op: 'profile.status' })).toMatchObject({ enabled: false, manual: true });
        expect(await who.interact(automatic)).toBeNull();
      } else expect(opened).toBeNull();
      const prepared = await who.interact({ op: 'profile.prepare' });
      if (!prepared || !('op' in prepared) || prepared.op !== 'profile.prepare') throw Error('Review not created');
      expect(prepared.digest).toBe(personProfileDigest(prepared.grant));
      expect(prepared.grant.controller).toBe(who === siwe ? lower(eoa.address) : null);
      const signature = who === pk ? await passkey.signDigest(prepared.digest) :
        who === siwe ? await eoa.signMessage({ message: { raw: prepared.digest } }) : undefined;
      const approve = { op: 'profile.enable', nonce: prepared.grant.nonce, confirm: true, ...(signature && { signature }) } as const;
      expect(await who.interact(approve)).toMatchObject({ op: 'profile.enable', enabled: true });
      expect(await who.interact(approve)).toBeNull();
      if (who === pk || who === siwe) expect(await who.interact(automatic)).toBeNull();
      expect(await who.interact(profile)).toEqual({ ok: true, revision: 0, record: null });
      expect(await who.interact({ op: 'profile.disable' })).toMatchObject({ enabled: false });
      expect(await who.interact(profile)).toBeNull();
      // Ask has its own request scope after explicit profile withdrawal. The
      // record is encrypted in the owner vault before it can be confirmed.
      const requestId = crypto.randomUUID(), proposalId = crypto.randomUUID(), playbookDigest = random();
      const record = { kind: 'note', title: note.title, body: note.body } as const;
      expect(await who.interact({ op: 'ask.begin', requestId })).toMatchObject({ op: 'ask.begin', assignment: null });
      expect(await who.interact({ op: 'ask.stage', requestId, proposalId, playbookDigest, record }))
        .toEqual({ op: 'ask.stage', proposalId });
      expect(JSON.stringify([...rows.values()])).not.toContain(record.body);
      const take = { op: 'ask.consume', requestId: crypto.randomUUID(), proposalId } as const;
      const confirmed = await who.interact(take);
      expect(confirmed).toEqual({ op: 'ask.consume', record, assignment: null, playbookDigest });
      if (who === maya) {
        if (!confirmed || !('op' in confirmed) || confirmed.op !== 'ask.consume') throw Error('No approved note');
        const { kind, title, body } = confirmed.record;
        expect(await who.interact({ op: 'personal.record', command: { action: 'save', kind,
          record: { id: note.id, title, body, revision: 0 } } }))
          .toEqual({ op: 'personal.record', result: { action: 'save', kind: 'note', record: note } });
      }
      expect(await who.interact({ ...take, requestId: crypto.randomUUID() })).toBeNull();
      expect(await who.interact({ op: 'ask.current' })).toMatchObject({ op: 'ask.current' });
      expect(await who.interact(profile)).toBeNull();
    }
    const subject = 'did:pkh:eip155:' + chainId + ':' + maya.agent;
    const vc = await eventCredential(subject, chain.clock.now);
    expect(await vc.verify(vc.body, chain.clock.now)).toMatchObject({ valid: true, credential: { credentialSubject: { id: subject } } });
    const credential = { id: crypto.randomUUID(), title: 'Event registration', body: vc.body, revision: 1 };
    expect(await maya.interact({ op: 'personal.record', command: { action: 'save', kind: 'credential',
      record: { ...credential, revision: 0 } } })).toEqual({
      op: 'personal.record', result: { action: 'save', kind: 'credential', record: credential },
    });
    const sealed = JSON.stringify([...rows.values()]);
    expect(sealed).not.toContain(note.body);
    expect(sealed).not.toContain(vc.body);
    const getCredential = { action: 'get', kind: 'credential', id: credential.id } as const;
    const readCredential = { op: 'personal.record', command: getCredential } as const;
    expect(await pk.interact(readCredential)).toBeNull();
    const archive = { iss, chainId, agent: maya.agent, command: listNotes };
    expect(await gate.archive!({ ...archive, command: getCredential })).toBeNull();
    expect(await gate.archive!(archive)).toBeNull();
    type Person = Awaited<ReturnType<typeof open>>;
    const give = (from: Person, to: Person) => from.act({ action: 'delegate', delegate: to.agent, displayName: 'Maya', confirm: true });
    async function grant(from: Person, to: Person) {
      const result = await give(from, to);
      if (result?.action !== 'delegate' || result.record.delegate !== to.agent) throw Error('Private grant rejected');
      return result.record.grant;
    }
    const read = (from: Person, to: Person, id: Hex) => to.act({ action: 'read', owner: from.agent, grant: id });
    expect(await give(pk, maya)).toBeNull();
    expect(await give(google, maya)).toBeNull();
    expect(await read(maya, google, await grant(maya, google))).toEqual({ action: 'read', displayName: 'Maya' });
    const id = await grant(maya, pk);
    expect(await give(maya, pk)).toBeNull();
    expect(await read(maya, siwe, id)).toBeNull();
    release = false;
    expect(await read(maya, pk, id)).toBeNull();
    release = true;
    const replies = await Promise.all([read(maya, pk, id), read(maya, pk, id)]);
    expect(replies.filter(Boolean)).toEqual([{ action: 'read', displayName: 'Maya' }]);
    expect(await read(maya, pk, id)).toBeNull();
    const stop = await grant(maya, siwe);
    interrupt = async () => { expect((await maya.act({ action: 'withdraw', grant: stop }))?.action).toBe('withdraw'); };
    expect(await read(maya, siwe, stop)).toBeNull();
    interrupt = undefined;
    gate = createPrivateAgentGate(ports);
    expect(await read(maya, siwe, stop)).toBeNull();
    expect(await maya.act({ action: 'summary' })).toMatchObject({ grants: [] });
    // Use wall time for the broker's real cookie lifetime. The reader still
    // observes only Anvil's controlled block clock.
    const homeGate = createPrivateAgentGate({ ...ports, now: () => Math.floor(Date.now() / 1000) });
    const home = (ordinal: number) => openEmailHome({ gate: homeGate, ordinal, resolve: async hash => {
      const k = await custodian({ hash, rotation: 0 });
      return lower((await account.describeAgentAccount({ salt: 0n, custodians: [k.cSub] })).address);
    } });
    expect((await home(1)).agent === maya.agent).toBe(true);
    const fresh = await home(3);
    expect((await home(3)).agent === fresh.agent).toBe(true);
    if (process.env.AP_PRIVATE_TIMINGS === '20') {
      const times: Record<string, number[]> = {};
      async function time<T>(step: string, run: () => Promise<T>) {
        const before = performance.now(), reads = rpcReads;
        const value = await run();
        (times[step] ??= []).push(performance.now() - before);
        (times[step + 'Reads'] ??= []).push(rpcReads - reads);
        return value;
      }
      for (let i = 100; i < 120; i++) {
        const primary = await time('broker', () => home(i + 200));
        const returning = await time('reconnect', () => home(i + 200));
        expect(returning.agent === primary.agent).toBe(true);
        (times.verifyToSummary ??= []).push(primary.elapsedMs);
        (times.reconnectToSummary ??= []).push(returning.elapsedMs);
        const first = await time('first', async () => open(await email(i)));
        const again = await time('return', async () => open(await email(i)));
        expect(first.agent).toBe(again.agent);
        const key = await time('grant', () => grant(first, siwe));
        expect(await time('read', () => read(first, siwe, key))).toEqual({ action: 'read', displayName: 'Maya' });
      }
      process.stdout.write('Private trial milliseconds ' + JSON.stringify(times) + '\n');
    }
    if (process.env.AP_PRIVATE_SIGNINS === '2000') {
      // One local station, independent synthetic broker stores per person.
      // Count complete server-side ceremonies, never print the identities.
      const ids = new Set<Hex>(), milliseconds: number[] = [];
      const signed = audit.actions().length;
      const first = performance.now(), readStart = rpcReads;
      for (let batch = 0; batch < 250; batch++) {
        const opened = await Promise.all(Array.from({ length: 8 }, (_, i) => home(10000 + batch * 8 + i)));
        for (const result of opened) { ids.add(result.agent); milliseconds.push(result.elapsedMs); }
      }
      const elapsedMs = performance.now() - first, reads = rpcReads - readStart;
      expect(ids.size).toBe(2000);
      expect(audit.actions().length - signed).toBe(2000);
      milliseconds.sort((a, b) => a - b);
      process.stdout.write('Private Home cohort ' + JSON.stringify({ distinct: ids.size, concurrency: 8, elapsedMs,
        reads, writes: writes - setupWrites, p50: milliseconds[999], p95: milliseconds[1899] }) + '\n');
    }
    for (const { agent } of [maya, pk, siwe, google]) expect(await client.getCode({ address: agent })).toBeUndefined();
    expect((await client.getBlock({ blockTag: 'latest' })).hash === start.hash).toBe(true);
    expect(writes - setupWrites).toBe(0);
    if (process.env.AP_PRIVATE_TIMINGS === '20') {
      // A changing head forces infrastructure rechecks. Mining these empty
      // blocks is test setup, outside the timing of each code submission.
      const samples: number[] = [], reads: number[] = [];
      for (let i = 0; i < 20; i++) {
        await chain.settle();
        const rpcStart = rpcReads;
        samples.push((await home(i + 500)).elapsedMs);
        reads.push(rpcReads - rpcStart);
      }
      expect(writes - setupWrites).toBe(0);
      process.stdout.write('Private new blocks ' + JSON.stringify({ samples, reads }) + '\n');
    }
    await chain.later(901);
    expect(await maya.act({ action: 'summary' })).toBeNull();
    expect(await maya.act(listNotes)).toBeNull();
    const again = await open(await email(1));
    expect(again.agent).toBe(maya.agent);
    expect(await again.interact(readCredential)).toEqual({
      op: 'personal.record', result: { action: 'get', kind: 'credential', record: credential },
    });
    if (original.proof.kind !== 'email') throw Error('Unexpected sign-in kind');
    const key = await custodian(original.proof);
    const plan = await account.describeAgentAccount({ salt: 0n, custodians: [key.cSub] }, again.agent);
    const wallet = createWalletClient({ chain: foundry, transport: http(rpcUrl) });
    const [payer] = await wallet.getAddresses();
    if (!payer || chainId !== foundry.id) throw Error('Requires local Anvil');
    expect(writes).toBe(setupWrites);
    await wallet.sendTransaction({ account: payer, to: factory, data: plan.factoryCalldata });
    await chain.settle();
    expect(await state(again.agent)).toBe('deployed');
    expect(await again.act({ action: 'summary' })).toBeNull();
    expect(await again.act(listNotes)).toBeNull();
    expect(await again.interact({ op: 'ask.current' })).toBeNull();
    expect(await again.interact(readCredential)).toBeNull();
    expect(await gate.open(await email(1))).toBeNull();
    // The private archive RPC runs only after deployed owner authentication
    // in Home. The gate independently checks the enrollment and chain state.
    expect(await gate.archive!(archive)).toEqual({ ...listNotes, records: [{ id: note.id, title: note.title, revision: 1 }] });
    expect(await gate.archive!({ ...archive, command: { action: 'get', kind: 'note', id: note.id } }))
      .toEqual({ action: 'get', kind: 'note', record: note });
    const restored = await gate.archive!({ ...archive, command: getCredential });
    if (restored?.action !== 'get') throw Error('Missing archived credential');
    expect(restored.record).toEqual(credential);
    expect(await vc.verify(restored.record.body, chain.clock.now)).toMatchObject({
      valid: true, credential: { credentialSubject: { id: subject } },
    });
    expect(writes - setupWrites).toBe(1); // Only the deliberate factory deployment.
  } finally {
    vi.unstubAllEnvs();
    globalThis.fetch = fetchRpc;
    guard.restore();
    await chain.stop();
    db.close();
    audit.d.sqlite.close();
    expect(guard.refused).toEqual([]);
  }
}, process.env.AP_PRIVATE_SIGNINS === '2000' ? 600000 : 180000);
