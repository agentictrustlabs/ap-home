// Opt in with DEMO_RECOVERY_FORGE_OUT. Start a new local chain, never a fork.
// Exercise the production Home handlers and browser helpers without a hosted account.
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { it, vi } from 'vitest';
import type { Browser, Page } from '@playwright/test';
import type { Env, FnContext } from '../_lib/server-broker';
import { createPublicClient, createWalletClient, encodeFunctionData, http, keccak256, stringToHex, toHex, zeroAddress, zeroHash, type Abi, type Hex, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { AgentAccountClient, buildExecuteBatchCallData } from '@agenticprimitives/agent-account';
import { hashDelegation } from '@agenticprimitives/delegation';
import type { DelegationWire } from '../../src/lib/delegation';
import { generateBrokerKeypair, importJwks } from '@agenticprimitives/connect';

const out = process.env.DEMO_RECOVERY_FORGE_OUT;
const artifact = (name: string): { abi: Abi; bytecode: { object: Hex } } =>
  JSON.parse(readFileSync(join(out!, name + '.sol', name + '.json'), 'utf8'));
const local = 'http://127.0.0.1:';

type Sign = (digest: Hex) => Promise<Hex>;
interface RecoveryVault {
  confirmContinuity(): Promise<void>;
  recover(sign: Sign): Promise<void>;
  confirmRetired(): Promise<void>;
  close(): void;
}
type Handler = (context: FnContext) => Promise<Response>;
const origin = 'http://localhost:5373';

it.skipIf(!out)('Nathan recovers his original Home with an independent Chromium passkey and retires both credentials in turn', async () => {
  let browser: Browser | undefined;
  let vault: RecoveryVault | undefined;
  const chain = spawn('anvil', ['--host', '127.0.0.1', '--port', '0', '--chain-id', '31337',
    '--hardfork', 'osaka', '--mnemonic-random', '12', '--accounts', '1'],
  { env: { PATH: process.env.PATH, NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'ignore'] });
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
    let published: unknown;
    const request = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (target === origin + '/jwks' && published) return Response.json(published);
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
    const delegationManager = await deploy('DelegationManager', [governance]);
    const validator = await deploy('UniversalSignatureValidator');
    const factory = await deploy('AgentAccountFactory', [entryPoint, delegationManager, policy, operator, operator,
      governance, registry, true, zeroAddress]);
    const entry = { address: entryPoint, abi: artifact('EntryPoint').abi };
    const client = new AgentAccountClient({ factory, chainId: 31337, entryPoint, rpcUrl: url });
    const predict = (custodian: Address) => client.getAddressForAgentAccount({ custodians: [custodian], salt: 0n });

    stage = 'deploy local Home';
    const contracts = {
      chainId: 31337, contractsGeneration: 5, entryPoint, universalSignatureValidator: validator,
      agentAccountFactory: factory, delegationManager, custodyPolicy: policy,
      agentAccountImplementation: await rpc.readContract({ address: factory, abi: artifact('AgentAccountFactory').abi, functionName: 'accountImplementation' }),
      timestampEnforcer: await deploy('TimestampEnforcer'), allowedTargetsEnforcer: await deploy('AllowedTargetsEnforcer'),
      allowedMethodsEnforcer: await deploy('AllowedMethodsEnforcer'), valueEnforcer: await deploy('ValueEnforcer'),
    };
    const config = {
      NEXT_PUBLIC_CHAIN_ID: '31337', NEXT_PUBLIC_CONTRACTS_JSON: JSON.stringify(contracts),
      NEXT_PUBLIC_RPC_URL: url, NEXT_PUBLIC_CREDENTIAL_METHODS: 'google,email,passkey',
    };
    for (const [k, v] of Object.entries(config)) vi.stubEnv(k, v);
    const initial = generatePrivateKey();
    const primary = privateKeyToAccount(initial).address;
    const spare = privateKeyToAccount(generatePrivateKey());
    const account = await predict(primary);
    const sa = { address: account, abi: artifact('AgentAccount').abi };
    stage = 'create original account';
    await mine(await wallet.writeContract({ ...transaction, address: factory, abi: artifact('AgentAccountFactory').abi,
      functionName: 'createAgentAccount', args: [[0, [primary], [], zeroHash, 0n, 0n, zeroHash], [0, 0, 0, 0, 0, 0, 0], 0n] }));
    check(await rpc.getBytecode({ address: account }));
    await mine(await wallet.writeContract({ ...transaction, ...entry, functionName: 'depositTo', args: [account], value: 10n ** 18n }));
    const held = async (credential: Address) => await rpc.readContract({ ...sa, functionName: 'isExternalCustodianOrPasskey', args: [credential] });
    const valid = async (message: Hex, signature: Hex) => await rpc.readContract({ ...sa,
      functionName: 'isValidSignature', args: [message, signature] }) === '0x1626ba7e';
    const challenge = keccak256(stringToHex('demo-recovery|' + account + '|' + randomBytes(32).toString('hex')));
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

    const act = (functionName: string, args: unknown[]) => buildExecuteBatchCallData([{ to: account, value: 0n,
      data: encodeFunctionData({ abi: sa.abi, functionName, args }) }]);
    stage = 'configure development persona';
    const kv = new Map<string, string>();
    const signer = await generateBrokerKeypair('ES256');
    const env = {
      ESTATE_STAGE: 'development', DEMO_PERSONAS_ENABLED: 'true', DEMO_SSO_AUD: 'demo-sso',
      DEMO_PERSONA_KEYS: JSON.stringify({ nathan: { sa: account, eoaPrivateKey: initial, name: 'Nathan' } }),
      RPC_URL: url, BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', signer.privateKey)), BROKER_KID: 'local',
      AUTH_CODES: {
        async get(key: string) { return kv.get(key) ?? null; },
        async put(key: string, value: string) { kv.set(key, value); },
        async delete(key: string) { kv.delete(key); },
        async list({ prefix = '' } = {}) {
          return { keys: [...kv.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true };
        },
      },
    } as unknown as Env;
    const { getServer } = await import('../_lib/server-broker');
    const { verifySession } = await import('../_lib/home-session');
    const { readRecognition } = await import('../_lib/recognition');
    const endpoints: Record<string, Handler> = {
      '/connect/demo-signin': (await import('./demo-accounts')).onRequestPost,
      '/connect/persona-sign': (await import('./persona-sign')).onRequestPost,
      '/connect/passkey-challenge': (await import('./passkey-challenge')).onRequestGet,
      '/connect/passkey/link': (await import('./passkey-link')).onRequestPost,
      '/connect/passkey': (await import('./passkey')).onRequestPost,
    };
    const { jwks } = await getServer(env);
    published = jwks;
    const keys = await importJwks(jwks);
    const runtime = join(__dirname, '../../../agent-runtime/src/custody-oidc.ts');
    const { verifyHomeSession } = await import(/* @vite-ignore */ runtime);
    const acceptedByRuntime = async (token: string) => {
      const verified = await verifyHomeSession(token, {
        BROKER_JWKS_URL: origin + '/jwks', BROKER_ISS: origin, DEMO_SSO_AUD: 'demo-sso',
        ESTATE_STAGE: 'development', CHAIN_ID: '31337', RPC_URL: url,
      });
      return verified.ok && verified.sa.toLowerCase() === account.toLowerCase();
    };
    const authorized = async (token: string) => {
      const proof = await verifySession(token, { keys, expectedIss: origin, expectedAud: 'demo-sso' }, env);
      return proof.ok && proof.session.sub.toLowerCase() === 'eip155:31337:' + account.toLowerCase();
    };
    const post = (path: string, body: object, token?: string) =>
      endpoints[path]!({ env, request: new Request(origin + path, { method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify(body),
      }) });
    stage = 'build browser client';
    const script = execFileSync(join(process.cwd(), 'node_modules/.bin/esbuild'), [
      '--bundle', '--platform=browser', '--format=iife', '--global-name=pilot', '--log-level=error',
      '--define:process.env=' + JSON.stringify(config),
    ], {
      input: [
        "export { registerPasskey, signWithPasskey } from './src/lib/passkey';",
        "export { linkedPasskeyLogin, derivePasskeyRpIdHash } from './src/connect-client';",
        "export { linkPasskeyToHome } from './src/home/security-ceremonies';",
        "export { whitelabel } from './src/whitelabel/config';",
      ].join('\n'),
      maxBuffer: 8_000_000, encoding: 'utf8', env: { PATH: process.env.PATH, NODE_ENV: 'test' },
    });
    stage = 'launch Chromium';
    const { chromium } = createRequire(import.meta.url)('@playwright/test') as typeof import('@playwright/test');
    browser = await chromium.launch({ headless: true });
    const blocked: string[] = [];
    const profile = async (): Promise<Page> => {
      const context = await browser!.newContext({ serviceWorkers: 'block' });
      const page = await context.newPage();
      await context.route('**/*', async route => {
        const req = route.request();
        const dest = new URL(req.url());
        if (dest.origin === url && req.method() === 'OPTIONS') {
          return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type' } });
        }
        if (dest.origin === url && req.method() === 'POST' && req.postDataJSON()?.method === 'eth_call') {
          const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: req.postData() });
          return route.fulfill({ status: response.status, body: await response.text(), headers: { 'access-control-allow-origin': origin, 'content-type': 'application/json' } });
        }
        if (dest.origin !== origin) { blocked.push('foreign'); return route.abort(); }
        if (dest.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Isolated Home</title>' });
        const endpoint = endpoints[dest.pathname];
        if (!endpoint) { blocked.push('unknown'); return route.abort(); }
        const response = await endpoint({ env, request: new Request(req.url(), { method: req.method(), headers: await req.allHeaders(), body: req.postData() }) });
        await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
      });
      await page.goto(origin);
      await page.addScriptTag({ content: script });
      return page;
    };
    stage = 'primary browser sign-in';
    const first = await profile();
    const user = { handle: 'nathan', client_id: 'coach-assist-ws' };
    const { homeSession: original, delegation } = await first.evaluate(async body => {
      const login = await fetch('/connect/demo-signin', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
      const { homeSession, delegation } = await login.json();
      return { homeSession: homeSession as string, delegation: delegation as DelegationWire };
    }, user);
    check(original && await authorized(original) && await acceptedByRuntime(original));
    check(delegation.delegator.toLowerCase() === account.toLowerCase());
    const appDigest = hashDelegation({ ...delegation, salt: BigInt(delegation.salt) }, 31337, delegationManager);
    check(await valid(appDigest, delegation.signature));
    const sign: Sign = async digest => {
      const result = await post('/connect/persona-sign', { digest }, original);
      check(result.ok);
      return (await result.json() as { signature: Hex }).signature;
    };
    const oldProof = await sign(challenge);
    check(await valid(challenge, oldProof));
    stage = 'create encrypted data and delegation';
    // Keep Worker-specific D1 globals out of Next's compilation.
    const helper = join(__dirname, '../../../vault/test/support/demo-vault-recovery.ts');
    const { startDemoVaultRecovery } = await import(/* @vite-ignore */ helper);
    const evidence: RecoveryVault = await startDemoVaultRecovery({ owner: account, rpcUrl: url, delegationManager, validator, sign, enforcers: contracts });
    vault = evidence;
    stage = 'register WebAuthn on an independent browser profile';
    const second = await profile();
    const cdp = await second.context().newCDPSession(second);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
      protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
      isUserVerified: true, automaticPresenceSimulation: true,
    } });
    check(await second.evaluate(() => pilot.whitelabel.onboarding.credentialMethods.join(',') === 'google,email,passkey'));
    const key = await second.evaluate(async () => {
      const p = await pilot.registerPasskey('Nathan backup', { cache: false });
      return { digest: p.credentialIdDigest, x: p.pubKeyX, y: p.pubKeyY, rpIdHash: await pilot.derivePasskeyRpIdHash() };
    });
    stage = 'approve enrollment and link the backup';
    const link = () => first.evaluate(({ account, digest, token }) => pilot.linkPasskeyToHome(account, digest, token),
      { account, digest: key.digest, token: original });
    check((await post('/connect/passkey/link', { agent: account, credentialIdDigest: key.digest }, original)).status === 409);
    await transact(act('addPasskey', [key.digest, key.x, key.y, key.rpIdHash]), sign);
    check(await client.hasPasskey(account, key.digest) && await held(primary));
    check(await link());
    check(await authorized(original) && await valid(challenge, await sign(challenge)));
    stage = 'remove access to the original browser';
    await first.context().close();
    await second.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    await second.context().clearCookies();
    await second.reload();
    await second.addScriptTag({ content: script });
    check(await second.evaluate(() => !localStorage.length && !sessionStorage.length));
    const login = () => second.evaluate(() => pilot.linkedPasskeyLogin());
    stage = 'fresh discoverable backup sign-in';
    const recovered = await login();
    if (recovered.status !== 'issued') throw new Error('sign-in failed');
    check(recovered.agent.toLowerCase() === account.toLowerCase() && await authorized(recovered.token));
    check(await acceptedByRuntime(recovered.token));
    stage = 'original grant before retirement';
    await evidence.confirmContinuity();
    check(await valid(appDigest, delegation.signature));
    const cookies = (await second.context().cookies()).map(c => c.name + '=' + c.value).join('; ');
    const recognition = () => readRecognition(new Request(origin, { headers: { cookie: cookies } }), env.AUTH_CODES, env);
    check((await recognition())?.passkeyDigest === key.digest);
    const backup: Sign = digest => second.evaluate(hash => pilot.signWithPasskey(hash), digest);
    const backupProof = await backup(challenge);
    check(await valid(challenge, backupProof));
    stage = 'retire original key via passkey';
    await transact(act('removeCustodian', [primary]), backup);
    check(!await valid(appDigest, delegation.signature));
    check(!await held(primary) && await client.hasPasskey(account, key.digest));
    check(!await valid(challenge, oldProof) && !await authorized(original));
    check(!await acceptedByRuntime(original) && await acceptedByRuntime(recovered.token));
    check(!(await post('/connect/persona-sign', { digest: challenge }, original)).ok);
    check((await post('/connect/demo-signin', user)).status === 403);
    check(await authorized(recovered.token) && await valid(challenge, backupProof));
    stage = 'restore original encrypted data with reviewed permissions';
    await evidence.recover(backup);
    // The same site and limits can be approved again explicitly. Never copy the old signature.
    const renewed = { ...delegation, salt: BigInt(delegation.salt) + 1n };
    const renewedDigest = hashDelegation(renewed, 31337, delegationManager);
    const renewedSignature = await backup(renewedDigest);
    check(await valid(renewedDigest, renewedSignature) && !await valid(appDigest, delegation.signature));
    stage = 'revoke backup with a separate replacement';
    await transact(act('addCustodian', [spare.address]), backup);
    check(await held(spare.address));
    const replace: Sign = digest => spare.signMessage({ message: { raw: digest } });
    await transact(act('removePasskey', [key.digest]), replace);
    check(!await client.hasPasskey(account, key.digest) && !await valid(challenge, backupProof));
    check(!await valid(renewedDigest, renewedSignature) && !await valid(appDigest, delegation.signature));
    check(!await authorized(recovered.token) && !await acceptedByRuntime(recovered.token) && !await recognition());
    check((await login()).status === 'rejected');
    check(await valid(challenge, await replace(challenge)));
    stage = 'check revoked vault permissions';
    await evidence.confirmRetired();
    check(!blocked.length);
  } catch (error) {
    // Do not include browser payloads, generated credentials, signed operations or provider errors.
    if (error instanceof Error && /^Isolated demo vault check failed at [a-zA-Z ]+$/.test(error.message)) throw error;
    throw new Error('Local rehearsal stopped at ' + stage + ' (' + (error instanceof Error ? error.name : 'error') + ')');
  } finally {
    vault?.close();
    chain.kill();
    await browser?.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }
}, 60_000);

declare const pilot: Pick<typeof import('../../src/lib/passkey'), 'registerPasskey' | 'signWithPasskey'>
  & Pick<typeof import('../../src/connect-client'), 'linkedPasskeyLogin' | 'derivePasskeyRpIdHash'>
  & Pick<typeof import('../../src/home/security-ceremonies'), 'linkPasskeyToHome'>
  & Pick<typeof import('../../src/whitelabel/config'), 'whitelabel'>;
