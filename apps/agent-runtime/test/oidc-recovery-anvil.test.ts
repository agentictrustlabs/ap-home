// Opt-in isolated exercise. The only RPC accepted is the ephemeral process
// this test starts. No provider, deployed estate, existing wallet or fork.
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { it, vi } from 'vitest';
import { createPublicClient, createWalletClient, encodeFunctionData, http, keccak256, stringToHex, toHex, zeroAddress, zeroHash, type Abi, type Hex, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { AgentAccountClient, buildExecuteBatchCallData } from '@agenticprimitives/agent-account';
import { generateBrokerKeypair, publishJwks, mintAgentSession } from '@agenticprimitives/connect';
import type { CanonicalAgentId } from '@agenticprimitives/types';
import app, { type Env } from '../src/index.js';
import { deriveSubjectCustodian, verifyHomeSession } from '../src/custody-oidc.js';
import { oidcSubjectKey } from '../src/custody-oidc-recovery.js';
import { prepareRecovery } from '../../../scripts/prepare-oidc-recovery.mts';
import { realChainEnv } from './helpers/audit-store.js';

const out = process.env.OIDC_DRILL_FORGE_OUT;
const artifact = (name: string): { abi: Abi; bytecode: { object: Hex } } =>
  JSON.parse(readFileSync(join(out!, name + '.sol', name + '.json'), 'utf8'));
const local = 'http://127.0.0.1:';
const broker = 'https://broker.invalid';
const person = { iss: 'https://issuer.invalid', sub: 'synthetic-resident' };

it.skipIf(!out)('retains the original account across lost OIDC root and denies retired credentials on isolated Anvil', async () => {
  const chain = spawn('anvil', ['--host', '127.0.0.1', '--port', '0', '--chain-id', '31337',
    '--mnemonic-random', '12', '--accounts', '1'],
  { env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'ignore'] });
  // Never log Anvil output, signatures, tokens, provider errors or fixture data.
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  let stage = 'local chain startup';
  const check = (ok: unknown) => { if (!ok) throw new Error('drill failed'); };
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(reject, 5000);
      chain.once('error', reject);
      chain.once('exit', () => { clearTimeout(timer); reject(); });
      chain.stdout.on('data', (data: Buffer) => {
        const m = /Listening on 127\.0\.0\.1:([0-9]+)/.exec(data.toString());
        if (m) { clearTimeout(timer); resolve(local + m[1]); }
      });
    });
    const signer = await generateBrokerKeypair('ES256');
    const jwks = await publishJwks([signer]);
    const request = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (target === broker + '/jwks') return Response.json(jwks);
      if (new URL(target).origin !== url) throw new Error('nonlocal request refused');
      return request(input, { ...init, redirect: 'error' });
    });
    const rpc = createPublicClient({ transport: http(url, { retryCount: 0 }), cacheTime: 0 });
    const wallet = createWalletClient({ transport: http(url, { retryCount: 0 }) });
    const [operator] = await wallet.getAddresses();
    check((await rpc.getChainId()) === 31337);
    const transaction = { account: operator, chain: null, gas: 14_000_000n };
    const mine = async (hash: Hex) => {
      const receipt = await rpc.waitForTransactionReceipt({ hash, timeout: 4_000, pollingInterval: 20 });
      check(receipt.status === 'success');
      return receipt;
    };
    const deploy = async (name: string, args: readonly unknown[] = []) => {
      stage = 'deploy ' + name;
      const { abi, bytecode } = artifact(name);
      const receipt = await mine(await wallet.deployContract({ ...transaction, abi, args, bytecode: bytecode.object }));
      check(receipt.contractAddress);
      return receipt.contractAddress!;
    };
    const entryPoint = await deploy('EntryPoint');
    const governance = await deploy('AgenticGovernance', [operator, operator, []]);
    const policy = await deploy('CustodyPolicy');
    const registry = await deploy('ApprovedHashRegistry');
    const factory = await deploy('AgentAccountFactory', [entryPoint, zeroAddress, policy, operator, operator,
      governance, registry, true, zeroAddress]);
    const entry = { address: entryPoint, abi: artifact('EntryPoint').abi };
    const client = new AgentAccountClient({ factory, chainId: 31337, entryPoint, rpcUrl: url });
    const predict = (custodian: Address) => client.getAddressForAgentAccount({ custodians: [custodian], salt: 0n });
    vi.stubEnv('A2A_CUSTODY_KMS_BACKEND', 'local-aes');
    vi.stubEnv('A2A_KMS_BACKEND', 'agentic-kms');
    vi.stubEnv('A2A_RELAYER_KMS_BACKEND', 'agentic-kms');
    vi.stubEnv('A2A_ALLOW_LOCAL_MASTER_KEY', 'false');
    vi.stubEnv('A2A_ALLOW_LOCAL_ENVELOPE_KEY', 'false');
    vi.stubEnv('A2A_MASTER_PRIVATE_KEY', undefined);
    const derive = (root: Hex) => deriveSubjectCustodian(person, root, {
      backend: 'local-aes', localSubjectCustody: 'explicit-root', rotation: 0, auditSink: { async write() {} },
    });
    stage = 'derive original and replacement credentials';
    const originalRoot = generatePrivateKey();
    const replacementRoot = generatePrivateKey();
    const old = await derive(originalRoot);
    const next = await derive(replacementRoot);
    const survivor = privateKeyToAccount(generatePrivateKey());
    stage = 'predict account';
    const account = await predict(old.cSub);
    check(account !== await predict(next.cSub));
    const sa = { address: account, abi: artifact('AgentAccount').abi };
    stage = 'create original account';
    await mine(await wallet.writeContract({ ...transaction, address: factory, abi: artifact('AgentAccountFactory').abi,
      functionName: 'createAgentAccount', args: [[0, [old.cSub], [], zeroHash, 0n, 0n, zeroHash], [0, 0, 0, 0, 0, 0, 0], 0n] }));
    check(await rpc.getBytecode({ address: account }));
    await mine(await wallet.writeContract({ ...transaction, ...entry, functionName: 'depositTo', args: [account], value: 10n ** 18n }));
    const held = async (credential: Address) => await rpc.readContract({ ...sa, functionName: 'isExternalCustodianOrPasskey', args: [credential] });
    const valid = async (message: Hex, signature: Hex) => await rpc.readContract({ ...sa,
      functionName: 'isValidSignature', args: [message, signature] }) === '0x1626ba7e';
    const challenge = keccak256(stringToHex('isolated-oidc-drill|' + account + '|' + randomBytes(32).toString('hex')));
    stage = 'original signing proof';
    const before = await old.sign(challenge);
    check(await valid(challenge, before));
    check(!await valid(challenge, await next.sign(challenge)));

    const transact = async (callData: Hex, sign: (digest: Hex) => Promise<Hex>) => {
      const nonce = await rpc.readContract({ ...entry, functionName: 'getNonce', args: [account, 0n] });
      const op = { sender: account, nonce, initCode: '0x', callData, preVerificationGas: 80_000n,
        accountGasLimits: toHex((1_500_000n << 128n) | 2_000_000n, { size: 32 }),
        gasFees: toHex((1_000_000_000n << 128n) | 20_000_000_000n, { size: 32 }),
        paymasterAndData: '0x', signature: '0x' };
      const digest = await rpc.readContract({ ...entry, functionName: 'getUserOpHash', args: [op] }) as Hex;
      op.signature = await sign(digest);
      await mine(await wallet.writeContract({ ...transaction, ...entry, functionName: 'handleOps', args: [[op], operator] }));
    };
    stage = 'pre-enroll independent custodian';
    await transact(buildExecuteBatchCallData([{ to: account, value: 0n,
      data: encodeFunctionData({ abi: sa.abi, functionName: 'addCustodian', args: [survivor.address] }) }]), old.sign);
    check(await held(survivor.address));
    check(await held(old.cSub));
    const survive = (digest: Hex) => survivor.signMessage({ message: { raw: digest } });

    stage = 'prepare isolated runtime';
    const now = Math.floor(Date.now() / 1000);
    const secret = randomBytes(32).toString('hex');
    const key = await oidcSubjectKey({ CHAIN_ID: '31337', AGENT_ACCOUNT_FACTORY: factory }, person.iss, person.sub);
    const map = new Map([[key, account]]);
    const nonces = new Map<string, string>();
    const { env: audit } = await realChainEnv();
    const env = { ...audit, CSRF_SECRET: randomBytes(32).toString('hex'), ESTATE_STAGE: 'production', CHAIN_ID:'31337', CONTRACTS_GENERATION:'5',
      ENTRY_POINT: entryPoint, AGENT_ACCOUNT_FACTORY: factory, RPC_URL: url,
      BROKER_JWKS_URL: broker + '/jwks', BROKER_ISS: broker, DEMO_SSO_AUD: 'synthetic', ALLOWED_ORIGINS: broker,
      A2A_CUSTODY_BRIDGE_SECRET: secret, A2A_CUSTODY_ROOT_KEY: originalRoot,
      A2A_KMS_BACKEND:'agentic-kms', A2A_CUSTODY_KMS_BACKEND: 'local-aes', A2A_RELAYER_KMS_BACKEND:'agentic-kms',
      AKCS_BASE_URL: 'https://kms.invalid', AKCS_TENANT_ID: 'synthetic', AKCS_TOKEN: 'synthetic', AKCS_RELAY_KEY_ID: 'fixture',
      SUBJECT_SA_MAP: { get: async (name: string) => map.get(name) ?? null, put: async () => { throw new Error('map writes forbidden'); } },
      AUTH_CODES: { get: async (k: string) => nonces.get(k) ?? null, put: async (k: string, v: string) => { nonces.set(k,v); } },
    } as unknown as Env;
    const resolve = async () => {
      const body = JSON.stringify(person), ts = String(Date.now()), nonce = randomBytes(12).toString('hex');
      const sig = createHmac('sha256', secret).update([ts, nonce, '0x' + createHash('sha256').update(body).digest('hex'),
        'custody.google.resolve'].join('.')).digest('hex');
      return app.fetch(new Request('https://runtime.invalid/custody/oidc/resolve', { method: 'POST', body,
        headers: { 'content-type': 'application/json', 'x-bridge-timestamp': ts, 'x-bridge-nonce': nonce,
          'x-bridge-audience': 'custody.google.resolve', 'x-bridge-signature': sig } }), env);
    };
    const login = async () => {
      const response = await resolve();
      stage += ' HTTP ' + response.status;
      const body = await response.json() as { agent: Address };
      check(response.ok && body.agent.toLowerCase() === account.toLowerCase());
    };
    const session = (issued: number) => mintAgentSession({
      iss: broker, aud:'synthetic', ttlSeconds: 600, now: () => issued * 1000,
      sub: ('eip155:31337:' + account.toLowerCase()) as CanonicalAgentId, assurance: 'onchain-confirmed',
      principal: { kind: 'oidc', role: 'custody-grade', id: person.iss + '#' + person.sub, assurance: 'onchain-confirmed' },
    }, signer);
    const signed = async (token: string) => {
      const csrf = await app.fetch(new Request('https://runtime.invalid/auth/csrf', { headers:{origin:broker} }), env);
      const { token: proof } = await csrf.json() as {token:string};
      return app.fetch(new Request('https://runtime.invalid/custody/oidc/sign', { method:'POST',
        headers:{origin:broker, 'x-csrf-token':proof, 'content-type':'application/json'},
        body:JSON.stringify({ session:token, hash:challenge, sender:account }) }), env);
    };
    stage = 'original login';
    await login();
    const previous = await session(now - 60);
    stage = 'lost root';
    env.A2A_CUSTODY_ROOT_KEY = undefined;
    check(!(await resolve()).ok);
    stage = 'changed root cannot rebind';
    env.A2A_CUSTODY_ROOT_KEY = replacementRoot;
    check(!(await resolve()).ok);
    check(!(await signed(previous)).ok);

    const approval = { version: 1, chainId: 31337, factory, generation: 5, sessionsAfter: now - 1,
      entries: [{ digest: key.slice(-64), account, original: old.cSub, replacement: next.cSub, rotation: 0, epoch: '1' }] };
    env.OIDC_RECOVERY_APPROVALS = JSON.stringify(approval);
    stage = 'approval alone must confer no authority';
    check(!(await resolve()).ok);
    stage = 'recover through pre-existing custodian';
    const baseline = Buffer.from(JSON.stringify({ version: 1, estate: 'example', chainId: 31337, factory, kind: 'baseline',
      capturedAt: new Date().toISOString(), bindings: [...map] }));
    const approved = Buffer.from(JSON.stringify(approval));
    const checksum = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    const prepared = prepareRecovery({ estate: 'example', chainId: 31337, factory, generation: 5, count: 1,
      baselineSha256: checksum(baseline), approvalSha256: checksum(approved) }, baseline, approved);
    check(prepared.proposals.length === 1 && prepared.proposals[0].account === account);
    await transact(prepared.proposals[0].callData, survive);
    check(await held(next.cSub) && !(await held(old.cSub)) && await held(survivor.address));
    check(!await valid(challenge, before));
    stage = 'recover original address';
    await login();
    stage = 'reject older signed session';
    check(!(await verifyHomeSession(previous, env)).ok);
    check(!(await signed(previous)).ok);
    const fresh = await session(now);
    stage = 'fresh account session';
    check((await verifyHomeSession(fresh, env)).ok);
    const issued = await signed(fresh);
    stage = 'recovered account signature HTTP ' + issued.status;
    const result = await issued.json() as { signature: Hex };
    check(issued.ok && await valid(challenge, result.signature));
    stage = 'reject missing mapping, epoch mismatch, and alternate chain';
    map.clear();
    check(!(await resolve()).ok && !(await signed(fresh)).ok);
    map.set(key, account);
    env.OIDC_RECOVERY_APPROVALS = JSON.stringify({ ...approval, entries: [{ ...approval.entries[0], epoch: '2' }] });
    check(!(await resolve()).ok && !(await signed(fresh)).ok);
    env.OIDC_RECOVERY_APPROVALS = JSON.stringify({ ...approval, chainId: 1 });
    check(!(await resolve()).ok && !(await signed(fresh)).ok);
    env.OIDC_RECOVERY_APPROVALS = JSON.stringify(approval);
    stage = 'no rollback to original root';
    env.A2A_CUSTODY_ROOT_KEY = originalRoot;
    check(!(await resolve()).ok && !(await signed(fresh)).ok);
    env.OIDC_RECOVERY_APPROVALS = undefined;
    check(!(await resolve()).ok && !(await signed(fresh)).ok);
    env.OIDC_RECOVERY_APPROVALS = JSON.stringify(approval);
    env.A2A_CUSTODY_ROOT_KEY = replacementRoot;
    stage = 'deny revoked account access';
    await transact(buildExecuteBatchCallData([{ to: account, value: 0n,
      data: encodeFunctionData({ abi: sa.abi, functionName: 'removeCustodian', args: [next.cSub] }) }]), survive);
    check(!(await valid(challenge, result.signature)) && !(await held(next.cSub)));
    check(!(await resolve()).ok && !(await signed(fresh)).ok && !(await verifyHomeSession(fresh, env)).ok);
    check(map.size === 1 && map.get(key) === account && await held(survivor.address));
  } catch (e) {
    const kinds: string[] = [];
    while (e instanceof Error && kinds.length < 6) {
      kinds.push(e.constructor.name);
      e = e.cause;
    }
    throw new Error('Isolated recovery exercise stopped at ' + stage + ' (' + kinds.join('/') + ')');
  }
  finally {
    chain.kill();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }
}, 40_000);
