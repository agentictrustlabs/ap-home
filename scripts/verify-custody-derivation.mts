/**
 * Legacy online single-subject comparison (D-P0-1). Never a recovery or rotation approval.
 * Only an authorized operator may run this against approved endpoints. For offline population
 * checks use verify-oidc-recovery.mjs and docs/runbooks/oidc-custody-recovery.md.
 * The command no longer accepts a one-sided result as evidence. All provider diagnostics,
 * identifiers, derived addresses and command arguments must stay out of its output.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createPublicClient, http, isAddress, zeroAddress, type Address } from 'viem';
import { deriveSubjectSigner } from '@agenticprimitives/key-custody';

const FACTORY_ABI = [{
  type: 'function', name: 'getAddressForAgentAccount', stateMutability: 'view',
  inputs: [
    { type: 'tuple', components: [
      { name: 'mode', type: 'uint8' }, { name: 'custodians', type: 'address[]' },
      { name: 'threshold', type: 'uint256' }, { name: 'guardians', type: 'address[]' },
      { name: 'guardianThreshold', type: 'uint256' },
    ] },
    { type: 'tuple', components: [
      { name: 'custodyDelay', type: 'uint256' }, { name: 'guardianDelay', type: 'uint256' },
    ] },
    { name: 'salt', type: 'uint256' },
  ],
  outputs: [{ type: 'address' }],
}] as const;

function address(value: unknown): Address {
  if (typeof value !== 'string' || !isAddress(value) || value.toLowerCase() === zeroAddress) throw new Error('Invalid address');
  return value;
}

type Observation = {
  chainId: number;
  readChainId(): Promise<number>;
  localAddress(): Promise<Address>;
  remoteResponse(): Promise<Response>;
  accountFor(custodian: Address): Promise<Address>;
};

/** Isolated port so failure paths can be tested without any signer, subject or network. */
export async function compareSubject(input: Observation): Promise<'match' | 'mismatch' | 'inconclusive'> {
  try {
    if (!Number.isSafeInteger(input.chainId) || input.chainId <= 0 || await input.readChainId() !== input.chainId) return 'inconclusive';
    const local = address(await input.localAddress());
    const response = await input.remoteResponse();
    if (!response.ok || response.redirected) return 'inconclusive';
    const body = await response.json() as { address?: unknown; publicKeyAddress?: unknown };
    const remote = address(body.address ?? body.publicKeyAddress);
    if (body.publicKeyAddress !== undefined && address(body.publicKeyAddress).toLowerCase() !== remote.toLowerCase()) return 'inconclusive';
    if (local.toLowerCase() !== remote.toLowerCase()) return 'mismatch';
    const original = address(await input.accountFor(local));
    const candidate = address(await input.accountFor(remote));
    return original.toLowerCase() === candidate.toLowerCase() ? 'match' : 'mismatch';
  } catch {
    return 'inconclusive';
  }
}

function endpoint(value: string | undefined): string {
  const url = new URL(value ?? '');
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) throw new Error('Invalid endpoint');
  return url.href.replace(/\/$/, '');
}

export function parseTestIdentity(input: string) {
  const value: unknown = JSON.parse(input);
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(k => !['iss', 'sub', 'rotation'].includes(k))) return;
  const { iss, sub, rotation = 0 } = value as Record<string, unknown>;
  if (typeof iss !== 'string' || !iss.trim() || typeof sub !== 'string' || !sub.trim()
      || typeof rotation !== 'number' || !Number.isSafeInteger(rotation) || rotation < 0) return;
  return { iss, sub, rotation };
}

async function main() {
  // Never put subject identifiers in the process list or shell history.
  if (process.argv.length !== 2 || process.stdin.isTTY) return 'inconclusive';
  const identity = parseTestIdentity(readFileSync(0, 'utf8'));
  if (!identity) return 'inconclusive';
  const { iss, sub, rotation } = identity;
  const { MASTER: master, AKCS_TOKEN: token, AKCS_TENANT_ID: AKCS_TENANT } = process.env;
  if (!master || !token?.trim() || !AKCS_TENANT?.trim()) return 'inconclusive';
  const FACTORY = address(process.env.AGENT_ACCOUNT_FACTORY);
  const AKCS_BASE = endpoint(process.env.AKCS_BASE_URL);
  const client = createPublicClient({ transport: http(endpoint(process.env.RPC_URL), { fetchOptions: { redirect: 'error' } }) });
  return compareSubject({
    chainId: Number(process.env.CHAIN_ID),
    readChainId: () => client.getChainId(),
    accountFor: custodian => client.readContract({
      address: FACTORY, abi: FACTORY_ABI, functionName: 'getAddressForAgentAccount',
      args: [{ mode: 0, custodians: [custodian], threshold: 1n, guardians: [], guardianThreshold: 0n },
             { custodyDelay: 0n, guardianDelay: 0n }, 0n],
    }),
    localAddress: async () => {
      // The PUBLIC surface: the derived signer's address is C_sub; the raw key never leaves the package
      // (`deriveSubjectPrivateKeyHex` is deliberately not exported — audit ARCH-006 / PKG-KEY-CUSTODY-002).
      const signer = deriveSubjectSigner({
        backend: 'local-aes',
        config: { derivationSecretHex: master.startsWith('0x') ? master : `0x${master}` },
        subject: { iss, sub, rotation },
      });
      return signer.getSignerAddress();
    },
    remoteResponse: async () => {
      const body = JSON.stringify({ subject: { iss, sub, rotation }, derivationScheme: 'ap-oidc-custodian-secp256k1-v1' });
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)));
      const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      return fetch(`${AKCS_BASE}/v1/derived-signers/resolve`, {
        method: 'POST', redirect: 'error',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'x-akcs-tenant-id': AKCS_TENANT,
          'x-akcs-request-id': crypto.randomUUID(),
          'x-akcs-timestamp': new Date().toISOString(),
          'x-akcs-body-sha256': b64url(digest),
        },
        body,
      });
    },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await main().catch(() => 'inconclusive');
  if (result === 'match') {
    console.log('One subject matched. Full account continuity is unverified.');
  } else {
    console.error(result === 'mismatch' ? 'Custody comparison failed.' : 'Custody comparison incomplete. Check the approved configuration and providers privately.');
    process.exitCode = result === 'mismatch' ? 1 : 2;
  }
}
