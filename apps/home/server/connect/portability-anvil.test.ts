// HOME_PORTABILITY_FORGE_OUT points to an existing Forge build. Two isolated
// Anvil processes, independent Home keys, an in-memory private record transport.
// No hosted services. Never include wire contents, keys or RPC errors in output.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { it, vi } from 'vitest';
import { createPublicClient, createTestClient, createWalletClient, defineChain, http, zeroAddress, zeroHash, type Abi, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { AgentAccountClient } from '@agenticprimitives/agent-account';
import { toCanonicalAgentId } from '@agenticprimitives/identity-directory-adapters';
import { generateBrokerKeypair, mintAgentSession } from '@agenticprimitives/connect';
import type { Env, FnContext } from '../_lib/server-broker';
import type { DelegationWire } from '../../src/lib/delegation';

const out = process.env.HOME_PORTABILITY_FORGE_OUT;
const artifact = (name: string): { abi: Abi; bytecode: { object: Hex } } =>
  JSON.parse(readFileSync(join(out!, name + '.sol', name + '.json'), 'utf8'));
const synthetic = () => privateKeyToAccount(generatePrivateKey());
type Key = ReturnType<typeof synthetic>;
const sign = (key: Key) => (digest: Hex) => key.signMessage({ message: { raw: digest } });
const check = (ok: unknown, step: string) => { if (!ok) throw new Error('check ' + step); };
type Handler = (ctx: FnContext) => Promise<Response>;

async function start(chains: ChildProcess[], id: number) {
  const proc = spawn('anvil', ['--host', '127.0.0.1', '--port', '0', '--chain-id', String(id),
    '--hardfork', 'osaka', '--mnemonic-random', '12', '--accounts', '1'],
  { env: { PATH: process.env.PATH, NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'ignore'] });
  chains.push(proc);
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(reject, 5000);
    proc.once('error', reject);
    proc.once('exit', () => { clearTimeout(timer); reject(); });
    proc.stdout.on('data', (data: Buffer) => {
      const m = /Listening on 127\.0\.0\.1:([0-9]+)/.exec(data.toString());
      if (m) { clearTimeout(timer); resolve('http://127.0.0.1:' + m[1]); }
    });
  });
}

async function deployEstate(id: number, url: string, operator: Key, keys: Key[], app: Address) {
  const transport = http(url, { retryCount: 0 });
  const rpc = createPublicClient({ transport, cacheTime: 0 });
  check(await rpc.getChainId() === id, 'local chain id');
  // Identical deployment order under a single fresh synthetic signer gives
  // equal contract addresses. A different chain id alone separates domains.
  const chain = defineChain({ id, name: 'local', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [url] } } });
  await createTestClient({ mode: 'anvil', transport }).setBalance({ address: operator.address, value: 100n * 10n ** 18n });
  const wallet = createWalletClient({ account: operator, chain, transport });
  const mine = async (hash: Hex) => {
    const receipt = await rpc.waitForTransactionReceipt({ hash, timeout: 4_000, pollingInterval: 20 });
    check(receipt.status === 'success', 'transaction');
    return receipt;
  };
  const deploy = async (name: string, args: readonly unknown[] = []) => {
    const { abi, bytecode } = artifact(name);
    const receipt = await mine(await wallet.deployContract({ abi, args, bytecode: bytecode.object, gas: 14_000_000n }));
    check(receipt.contractAddress, 'deploy ' + name);
    return receipt.contractAddress!;
  };
  const entryPoint = await deploy('EntryPoint');
  const governance = await deploy('AgenticGovernance', [operator.address, operator.address, []]);
  const policy = await deploy('CustodyPolicy');
  const registry = await deploy('ApprovedHashRegistry');
  const delegationManager = await deploy('DelegationManager', [governance]);
  const validator = await deploy('UniversalSignatureValidator');
  const factory = await deploy('AgentAccountFactory', [entryPoint, delegationManager, policy, operator.address,
    operator.address, governance, registry, true, zeroAddress]);
  const factoryAbi = artifact('AgentAccountFactory').abi;
  const config = {
    chainId: id, contractsGeneration: 5, entryPoint, universalSignatureValidator: validator,
    agentAccountFactory: factory, delegationManager, custodyPolicy: policy,
    agentAccountImplementation: await rpc.readContract({ address: factory, abi: factoryAbi, functionName: 'accountImplementation' }),
    timestampEnforcer: await deploy('TimestampEnforcer'), allowedTargetsEnforcer: await deploy('AllowedTargetsEnforcer'),
    allowedMethodsEnforcer: await deploy('AllowedMethodsEnforcer'), valueEnforcer: await deploy('ValueEnforcer'),
    agentRelationship: await deploy('AgentRelationship'), agentNameRegistry: await deploy('AgentNameRegistry', [operator.address, governance]),
  };
  const client = new AgentAccountClient({ factory, chainId: id, entryPoint, rpcUrl: url });
  const accounts: Address[] = [];
  for (const key of keys) {
    const sa = await client.getAddressForAgentAccount({ custodians: [key.address], salt: 0n });
    await mine(await wallet.writeContract({ address: factory, abi: factoryAbi, gas: 14_000_000n,
      functionName: 'createAgentAccount', args: [[0, [key.address], [], zeroHash, 0n, 0n, zeroHash], [0, 0, 0, 0, 0, 0, 0], 0n] }));
    check(await rpc.getBytecode({ address: sa }), 'deploy SA');
    accounts.push(sa);
  }
  vi.resetModules();
  const browserConfig = {
    NEXT_PUBLIC_CHAIN_ID: String(id), NEXT_PUBLIC_CONTRACTS_JSON: JSON.stringify(config), NEXT_PUBLIC_RPC_URL: url,
    NEXT_PUBLIC_ESTATE_NAME: 'estate-' + id, NEXT_PUBLIC_HOME_MCP_ORIGIN: 'https://assistant.test',
    NEXT_PUBLIC_HOME_MCP_DELEGATE: app, NEXT_PUBLIC_HOME_MCP_ACT_DELEGATE: '',
  };
  for (const [k, v] of Object.entries(browserConfig)) vi.stubEnv(k, v);
  const { wireRef } = await import('../oidc/app-grant-row');
  const { getServer } = await import('../_lib/server-broker');
  const { verifyDelegation } = await import('../_lib/verify-delegation');
  const { verifyStewardship } = await import('../_lib/verify-stewardship');
  const { MCP_SERVER_ID } = await import('../../src/lib/inbox-delivery');
  const grants = await import('./app-grants');
  const received = await import('./received-delegations');
  const d = await import('../../src/lib/delegation');
  const person = accounts[0]!;
  const makeHome = async (name: string) => {
    const store = new Map<string, string>();
    const signer = await generateBrokerKeypair('ES256');
    const origin = 'https://' + name + '.test';
    const env = {
      RPC_URL: url, ESTATE_STAGE: 'development', DEMO_SSO_AUD: 'demo-sso', A2A_CUSTODY_URL: `https://records-${id}.test`,
      BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', signer.privateKey)), BROKER_KID: name,
      AUTH_CODES: {
        async get(k: string) { return store.get(k) ?? null; }, async put(k: string, v: string) { store.set(k, v); },
        async delete(k: string) { store.delete(k); },
        async compareAndSet(k: string, expected: string | null, replacement: string) {
          if ((store.get(k) ?? null) !== expected) return false;
          store.set(k, replacement);
          return true;
        },
      },
    } as unknown as Env;
    const token = await mintAgentSession({
      sub: toCanonicalAgentId(id, person), assurance: 'onchain-confirmed', aud: 'demo-sso', iss: origin, ttlSeconds: 600,
      principal: { kind: 'siwe-eoa', id: keys[0]!.address, assurance: 'onchain-confirmed', role: 'custody-grade' },
    }, (await getServer(env)).signer);
    const call = (handler: Handler, path: string, body?: unknown, session = token) => handler({ env, request: new Request(origin + '/connect/' + path, {
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
      headers: { authorization: 'Bearer ' + session, 'content-type': 'application/json' },
    }) });
    return {
      token, store, env,
      grants: (session = token) => call(grants.onRequestGet, 'app-grants', undefined, session),
      restore: (input: unknown) => call(grants.onRequestPost, 'app-grants', input),
      members: () => call(received.onRequestGet, 'received-delegations'),
    };
  };
  const renounce = async (delegate: Key, wire: DelegationWire) => {
    const signer = createWalletClient({ account: delegate, chain, transport });
    await createTestClient({ mode: 'anvil', transport }).setBalance({ address: delegate.address, value: 10n ** 18n });
    await mine(await signer.writeContract({ address: delegationManager, abi: artifact('DelegationManager').abi,
      functionName: 'revokeDelegationByOwner', args: [{ ...wire, salt: BigInt(wire.salt) }] }));
  };
  return { person, org: accounts[1]!, member: accounts[2]!, d, wireRef, MCP_SERVER_ID, makeHome, verifyDelegation, verifyStewardship, delegationManager, renounce, browserConfig };
}

type Estate = Awaited<ReturnType<typeof deployEstate>>;
type Home = Awaited<ReturnType<Estate['makeHome']>>;

// Optional Chromium rehearsal of the actual controls on two separate browser
// profiles. Intercept every request and serve only the isolated Home handlers.
async function browserTransfer(a: Estate, first: Home, second: Home) {
  const script = execFileSync(join(process.cwd(), 'node_modules/.bin/esbuild'), [
    '--bundle', '--platform=browser', '--format=iife', '--global-name=demo', '--jsx=automatic', '--log-level=error',
    '--define:process.env=' + JSON.stringify({ ...a.browserConfig, NODE_ENV: 'production' }),
  ], {
    input: [
      "import { createElement } from 'react';",
      "import { createRoot } from 'react-dom/client';",
      "import { AppGrantTransfer } from './src/components/portal/AppGrantTransfer';",
      "export const render = props => createRoot(document.getElementById('root')).render(createElement(AppGrantTransfer, props));",
    ].join('\n'),
    maxBuffer: 8_000_000, encoding: 'utf8', env: { PATH: process.env.PATH, NODE_ENV: 'test' },
  });
  const { chromium } = createRequire(import.meta.url)('@playwright/test') as typeof import('@playwright/test');
  const browser = await chromium.launch({ headless: true });
  try {
    let sent = 0;
    let code = '';
    const open = async (home: Home, origin: string) => {
      const page = await browser.newPage({ serviceWorkers: 'block' });
      page.setDefaultTimeout(4500);
      await page.route('**/*', async route => {
        const req = route.request();
        if (req.url() === origin + '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
        if (req.url() !== origin + '/connect/app-grants' || req.headers().authorization !== 'Bearer ' + home.token) return route.abort();
        const body = req.postData();
        if (body && (home !== second || !code || body.includes(code) || body.includes(first.token))) return route.abort();
        if (body) sent++;
        const response = body ? await home.restore(JSON.parse(body)) : await home.grants();
        return route.fulfill({ status: response.status, contentType: 'application/json', body: await response.text() });
      });
      await page.goto(origin);
      await page.addScriptTag({ content: script });
      await page.evaluate(props => (window as unknown as { demo: { render(p: unknown): void } }).demo.render(props),
        { token: home.token, person: a.person });
      return page;
    };
    const source = await open(first, 'https://first.test');
    const dest = await open(second, 'https://second.test');
    await source.getByText('Review transferable permissions').click();
    const [download] = await Promise.all([source.waitForEvent('download'), source.getByText('Download encrypted file').click()]);
    code = await source.locator('code').innerText();
    check(code.length === 43, 'transfer code');
    await source.getByText('Clear transfer code').click();
    await dest.locator('input[type=file]').setInputFiles(await download.path());
    await dest.getByLabel('Transfer code').fill(code);
    await dest.getByText('Review file on this device').click();
    await dest.getByText('Restore permission', { exact: true }).waitFor();
    check(sent === 0 && !second.store.size, 'owner review before sending');
    await dest.getByText('Restore permission', { exact: true }).click();
    await dest.getByText(/Permission restored for review/).waitFor();
    check(sent === 1, 'one owner-confirmed import');
  } finally {
    await browser.close();
  }
}

it.skipIf(!out)('restores grants on a second Home and requires a separate estate decision for the same account', async () => {
  const chains: ChildProcess[] = [];
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  let stage = 'start both local chains';
  try {
    const aUrl = await start(chains, 31337);
    const bUrl = await start(chains, 31338);
    const request = globalThis.fetch;
    const records = new Map<string, (path: string, body: Record<string, unknown>) => Response>();
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const read = records.get(u.origin);
      if (read) return read(u.pathname, JSON.parse(String(init?.body)));
      if (![aUrl, bUrl].includes(u.origin)) throw new Error('nonlocal request refused');
      return request(input, { ...init, redirect: 'error' });
    });
    const [operator, owner, orgKey, memberKey, app] = [synthetic(), synthetic(), synthetic(), synthetic(), synthetic()];
    const keys = [owner, orgKey, memberKey];
    const clientId = 'home-mcp', template = 'ask-as-me';
    stage = 'deploy first estate';
    const a = await deployEstate(31337, aUrl, operator, keys, app.address);
    const first = await a.makeHome('first');
    const second = await a.makeHome('second');
    stage = 'issue membership';
    const steward = a.d.toWire(await a.d.issueSiteDelegation(a.org, a.person, sign(orgKey), 3600));
    const member = a.d.toWire(await a.d.issueMemberProfileAccessDelegation(a.member, a.org, a.MCP_SERVER_ID, sign(memberKey), 3600));
    check(await a.verifyStewardship(first.env, a.org, a.person, steward), 'stewardship live');
    check((await a.verifyDelegation(first.env, member)).ok, 'membership live');
    const org = a.org.toLowerCase(), person = a.person.toLowerCase(), memberKeyId = 'org.membership:member:' + a.member.toLowerCase();
    const privateRoster = (tokens: string[], oversight: DelegationWire, membership: DelegationWire) =>
      (path: string, payload: Record<string, unknown>) => {
        const deny = () => Response.json({ ok: false }, { status: 403 });
        if (!tokens.includes(String(payload.session))) return deny();
        if (path === '/interactions/' + person + '/relationships.get') return Response.json({ ok: true, relationships: {
          orgs: { [org]: { org, relationship: 'steward', delegations: [oversight] } },
        } });
        if ((payload.stewardship as DelegationWire)?.signature !== oversight.signature) return deny();
        if (path === '/interactions/' + org + '/steward.record.list') return Response.json({ ok: true, records: [{ record_type: memberKeyId }] });
        if (path === '/interactions/' + org + '/steward.record.getMany' && JSON.stringify(payload.recordTypes) === JSON.stringify([memberKeyId])) {
          return Response.json({ ok: true, records: { [memberKeyId]: {
            type: 'ap.org.membership.v1', memberAgent: a.member, organizationAgent: a.org,
            roleAssignment: { assignedRole: 'member', materializedByDelegation: membership },
          } } });
        }
        return deny();
      };
    records.set(first.env.A2A_CUSTODY_URL!, privateRoster([first.token, second.token], steward, member));
    stage = 'verify original and cold-cache memberships';
    check((await second.grants(first.token)).status === 401, 'separate Home issuers');
    for (const home of [first, second]) {
      const doc = await (await home.members()).json();
      check(!doc.incomplete && doc.received.length === 1 && doc.received[0].viaOrg === org &&
        a.wireRef(doc.received[0].delegation) === a.wireRef(member), 'private member recovered');
      check(!home.store.size, 'membership recovered without cache');
    }
    stage = 'restore relying app from first Home';
    const wire = a.d.toWire(await a.d.issueAskAsMeDelegation(a.person, app.address, sign(owner), 3600));
    const key = 'app-grants:' + person;
    first.store.set(key, JSON.stringify([{ clientId, template, delegate: app.address, delegation: wire, issuedAt: Date.now(), origins: ['https://assistant.test'] }]));
    const source = (await (await first.grants()).json()).grants[0];
    const restore = { template, ref: source.ref, delegation: source.delegation };
    if (process.env.HOME_PORTABILITY_BROWSER === '1') await browserTransfer(a, first, second);
    else check((await second.restore({ clientId, restore })).ok, 'restore to second Home');
    const row = (await (await second.grants()).json()).grants[0];
    check(row.ref === source.ref && row.delegation.signature === wire.signature && row.askEveryTime && !row.terms &&
      !row.origins && second.store.size === 1 && second.store.has(key), 'exact original app wire without silent renewal');
    stage = 'deploy second estate';
    const b = await deployEstate(31338, bUrl, operator, keys, app.address);
    check(a.person === b.person && a.org === b.org && a.member === b.member &&
      a.delegationManager === b.delegationManager, 'same account and manager addresses');
    const other = await b.makeHome('other-estate');
    stage = 'check separate trust decisions';
    check((await other.restore({ clientId, restore })).status === 422, 'foreign grant refused');
    check(!(await b.verifyStewardship(other.env, b.org, b.person, steward)), 'foreign steward refused');
    check(!(await b.verifyDelegation(other.env, member)).ok, 'foreign membership refused');
    const rosterB = other.env.A2A_CUSTODY_URL!;
    records.set(rosterB, privateRoster([other.token], steward, member));
    check((await (await other.members()).json()).received.length === 0, 'A stewardship cannot read B members');
    const stewardB = b.d.toWire(await b.d.issueSiteDelegation(b.org, b.person, sign(orgKey), 3600));
    records.set(rosterB, privateRoster([other.token], stewardB, member));
    const partial = await (await other.members()).json();
    check(partial.incomplete && partial.received.length === 0, 'A member grant still refused with B stewardship');
    const memberB = b.d.toWire(await b.d.issueMemberProfileAccessDelegation(b.member, b.org, b.MCP_SERVER_ID, sign(memberKey), 3600));
    records.set(rosterB, privateRoster([other.token], stewardB, memberB));
    const localMembers = await (await other.members()).json();
    check(!localMembers.incomplete && localMembers.received.length === 1 &&
      b.wireRef(localMembers.received[0].delegation) === b.wireRef(memberB), 'B grants confirmed locally');
    const ref = b.wireRef(wire);
    check(ref !== restore.ref && (await other.restore({ clientId, restore: { ...restore, ref } })).status === 422, 'foreign signature refused');
    check(!other.store.size, 'no foreign pointers');
    const local = { ...wire, signature: await sign(owner)(ref) };
    check((await other.restore({ clientId, restore: { template, ref, delegation: local } })).ok, 'separate authorization in B');
    check((await (await other.grants()).json()).grants[0].ref === ref, 'B decision');
    check((await (await second.grants()).json()).grants[0].ref === restore.ref, 'A decision unchanged');
    stage = 'app renounces grant in A';
    await a.renounce(app, wire);
    check(!(await a.verifyDelegation(second.env, wire)).ok, 'A grant revoked');
    check((await (await second.grants()).json()).grants.length === 0, 'revoked A pointer hidden');
    check((await (await a.makeHome('third')).restore({ clientId, restore })).status === 422, 'revoked grant cannot be restored');
    check((await (await other.grants()).json()).grants[0].ref === ref, 'B grant remains valid');
  } catch (e) {
    const failed = e instanceof Error && e.message.startsWith('check ') ? e.message : 'local setup or handler';
    throw new Error('Local portability rehearsal at ' + stage + ' — ' + failed);
  } finally {
    for (const proc of chains) proc.kill();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  }
}, 60000);
