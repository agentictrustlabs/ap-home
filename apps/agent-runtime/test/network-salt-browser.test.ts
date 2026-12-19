// Optional integration across two checkouts. No deploy, external calls, secrets or real invitations.
// SALT_EXCHANGE_ROOT=/path/to/saltexchange pnpm exec vitest run test/network-salt-browser.test.ts
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { hashTypedData, verifyHash, type Address, type Hex } from 'viem';
import { emptyState } from 'ap-network';
import { context, origin, networkHost, mandateData } from '@ap-home/shared/network-mandate';
import { handleNetwork, handleNetworkConsent, type NetworkPorts } from '../src/personal-network.js';
import { networkEnrollment, type Challenge } from '../src/network-enrollment.js';
import { networkMembership, verifyNetworkMembership } from '../src/network-membership.js';
import { generateBrokerKeypair, mintIdToken, publishJwks } from '@agenticprimitives/connect';
import {
  buildCaveat,
  buildVaultRecordScopeCaveat,
  encodeTimestampTerms,
  encodeValueTerms,
  hashDelegation,
  ROOT_AUTHORITY,
  type Delegation,
} from '@agenticprimitives/delegation';
import { actReadsOf } from '@ap-home/shared/authority-observations';
import { observedActReads, TEST_DM, TEST_USV } from './helpers/observed-chain.js';
import { verifyRelyingIdToken } from '../src/custody-oidc.js';

vi.mock('@ap-home/shared/authority-observations', async (original) => ({
  ...(await original<typeof import('@ap-home/shared/authority-observations')>()),
  actReadsOf: vi.fn(),
}));
const address = (digit: string) => ('0x' + digit.repeat(40)) as Address;
const governor = '0x146295f679bc52b92ce26bfdcca23bbca8de68a8';
const env = {
  ESTATE_ID: 'faithnet',
  CHAIN_ID: '34348',
  BROKER_ISS: 'https://www.faithnet.me',
  BROKER_JWKS_URL: 'https://www.faithnet.me/test',
  DELEGATION_MANAGER: TEST_DM,
  UNIVERSAL_SIGNATURE_VALIDATOR: TEST_USV,
  TIMESTAMP_ENFORCER: address('3'),
  VALUE_ENFORCER: address('4'),
  ALLOWED_TARGETS_ENFORCER: address('5'),
  AGENT_RELATIONSHIP: address('6'),
  AGENT_NAME_REGISTRY: address('7'),
};

const root = process.env.SALT_EXCHANGE_ROOT;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it.skipIf(!root)(
  'Organization and Vetter connect through their own named personal agents in Chromium',
  async () => {
    const { tsImport } = createRequire(join(root!, 'package.json'))('tsx/esm/api');
    const { exerciseHome } = await tsImport(join(root!, 'scripts/network-home-browser.mts'), import.meta.url);
    const accounts = [generatePrivateKey(), generatePrivateKey()].map((key) => privateKeyToAccount(key));
    const ids = accounts.map((a) => a.address.toLowerCase() as Address);
    const names = ['elena.me', 'robin.me'];
    const broker = await generateBrokerKeypair('ES256');
    const jwks = await publishJwks([broker as never]);
    const tokens = await Promise.all(
      ids.map((person) =>
        mintIdToken(
          {
            sub: ('eip155:34348:' + person) as Parameters<typeof mintIdToken>[0]['sub'],
            iss: env.BROKER_ISS,
            aud: context,
            nonce: crypto.randomUUID(),
            ttlSeconds: 600,
          },
          broker,
        ),
      ),
    );
    const members = new Set<Address>();
    const revoked = new Set<Address>();
    const grants = new Set<Address>();
    const admission: Delegation[] = ids.map((delegate) => ({
      delegator: governor,
      delegate,
      salt: 8n,
      authority: ROOT_AUTHORITY,
      signature: '0x1234',
      caveats: [
        buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: ['vault:org.profile'], ops: ['read'] }]),
        buildCaveat(env.TIMESTAMP_ENFORCER, encodeTimestampTerms(0, Math.floor(Date.now() / 1000) + 3600)),
        buildCaveat(env.VALUE_ENFORCER, encodeValueTerms(0n)),
      ],
    }));
    const hashes = admission.map((d) => hashDelegation(d, 34348, TEST_DM));
    // Stand in only for remote RPC, broker, naming and account storage.
    vi.mocked(actReadsOf).mockImplementation(() =>
      observedActReads(
        {
          isValidSig: (signer, digest, sig) => signer === governor && hashes.includes(digest) && sig === '0x1234',
          isRevoked: (digest) => !hashes.includes(digest) || revoked.has(ids[hashes.indexOf(digest)]!),
        },
        env,
      ),
    );
    let linksOffline = true;
    const redirects: (RequestRedirect | undefined)[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      // Workers reject redirect='error' during Request construction. A Node mock would otherwise hide this.
      if (init?.redirect && !['manual', 'follow'].includes(init.redirect))
        throw new TypeError('Unsupported redirect mode in Workers');
      if (url === env.BROKER_JWKS_URL) return Response.json(jwks);
      if (url === env.BROKER_ISS + '/connect/session-status') return Response.json({ active: true });
      const id = tokens.findIndex((t) => new Headers(init?.headers).get('authorization') === 'Bearer ' + t);
      if (url === env.BROKER_ISS + '/connect/related-orgs' && id >= 0) {
        redirects.push(init?.redirect);
        if (init?.redirect !== 'manual') throw Error('Do not forward the app bearer on redirects');
        if (id === 0 && linksOffline) {
          linksOffline = false;
          return Response.json({ error: 'unavailable' }, { status: 503 });
        }
        const row = { orgAgent: governor, relationship: 'member', role: id === 0 ? 'organization' : 'vetter' };
        const d = admission[id]!;
        return Response.json({
          orgs: [members.has(ids[id]!) ? { ...row, memberAccessDelegation: { ...d, salt: String(d.salt) } } : row],
        });
      }
      throw Error('Unexpected test request');
    });
    const documents = new Map(ids.map((id) => [id, emptyState(id)]));
    const stores = new Map(ids.map((id) => [id, new Map<string, unknown>()]));
    const check = (address: Address, hash: Hex, signature: Hex) => verifyHash({ address, hash, signature });
    const op = async (owner: Address, cmd: Record<string, unknown>) => {
      const s = stores.get(owner)!;
      return networkEnrollment(
        {
          async get(key) {
            return structuredClone(s.get(key));
          },
          async put(key, value) {
            s.set(key, structuredClone(value));
          },
          async delete(key) {
            return s.delete(key);
          },
        },
        owner,
        cmd,
        check,
        grants.has(owner),
        ['approve', 'remove'].includes(cmd.kind as string),
        Date.now(),
      );
    };
    const ports = (token: string): NetworkPorts => ({
      async caller() {
        const who = await verifyRelyingIdToken(token, env);
        return who.ok ? { ok: true, sa: who.sa, app: who.clientId } : who;
      },
      check,
      naming: {
        reverseResolve: async (id) => (ids.includes(id) ? names[ids.indexOf(id)]! : null),
        resolveName: async (n) => ids[names.indexOf(n)] ?? null,
      },
      directory: () => ({
        names: async () => ({ people: ids.map((person,i) => ({person,name:names[i]!})), partial:false }),
        records: async name => ({displayName: name === 'robin.me' ? 'Robin Morgan' : 'Elena Ruiz',
          description:'', siteUrl:'', orgRole:''}),
        discovery: async () => Response.json({ok:true,results:[]}),
        evidence: async () => ({claims:[],partial:false}),
      }),
      personal: {
        op,
        membership: (id, bearer) => networkMembership(env, id, bearer),
        verify: (id, proof) => verifyNetworkMembership(env, id, proof),
      },
      vault: (owner) => ({
        async read() {
          return structuredClone(documents.get(owner as Address)!);
        },
        async update(fn) {
          const state = structuredClone(documents.get(owner as Address)!);
          const value = fn(state);
          documents.set(owner as Address, state);
          return value;
        },
      }),
      transport: async () => {
        throw Error('no peer fetches permitted');
      },
    });
    const consent = (owner: Address, body?: object) =>
      handleNetworkConsent(
        new Request(networkHost + '/presence/network-consent?app=saltexchange', {
          method: body ? 'POST' : 'GET',
          headers: { origin: env.BROKER_ISS, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        env,
        ports(tokens[ids.indexOf(owner)]!),
        owner,
      );
    const prepare = async (owner: Address) => {
      const res = await consent(owner);
      const status = (await res.json()) as { challenge: Challenge };
      expect(status).toMatchObject({
        ok: true,
        mode: 'personal',
        owner,
        app: context,
        eligible: true,
        mandateActive: false,
      });
      const { challenge } = status;
      expect(challenge.mandate).toMatchObject({
        owner,
        endpoint: networkHost + '/network/peer',
        publicClaims: [],
      });
      expect(hashTypedData(mandateData(34348, challenge.mandate))).toBe(challenge.digest);
      return {
        action: 'approve',
        owner,
        digest: challenge.digest,
        signature: await accounts[ids.indexOf(owner)]!.sign({ hash: challenge.digest }),
      };
    };
    const activate = async (owner: Address) => {
      const body = await prepare(owner);
      expect(await (await consent(owner, body)).json()).toMatchObject({ mandateActive: true });
      grants.add(owner);
    };

    const calls: string[] = [];
    await exerciseHome({
      ids,
      session: (id: Address) => tokens[ids.indexOf(id)]!,
      admit: (id: Address) => members.add(id),
      revoke: (id: Address) => revoked.add(id),
      approve: activate,
      async handle(req: Request) {
        expect(req.headers.get('origin')).toBe(origin);
        expect(req.headers.has('cookie')).toBe(false);
        expect(req.headers.has('referer')).toBe(false);
        const command = (await req.clone().json()) as { action: string };
        const response = await handleNetwork(req, env, ports(req.headers.get('authorization')!.slice(7)));
        calls.push(command.action + ' ' + response.status);
        return response;
      },
    });
    expect(redirects.length).toBeGreaterThan(0);
    expect(new Set(redirects)).toEqual(new Set(['manual']));
    expect(calls.filter((c) => c === 'view 503')).toHaveLength(1);
    expect(calls.filter((c) => c === 'view 428')).toHaveLength(2);
    expect(calls.filter((c) => c === 'view 403')).toHaveLength(3);
    expect(calls).toEqual(expect.arrayContaining(['directory 200', 'resolve 200', 'connect 200', 'accept 200']));
  },
  45000,
);
