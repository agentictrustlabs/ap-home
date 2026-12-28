import type { Address, Hex } from 'viem';

export const context = 'saltexchange';
export const origin = 'https://saltexchange.faithnet.town';
export const networkHost = 'https://a2a.faithnet.io';
// SaltExchange's two installations have independent membership proofs and mandate domains.
// An incoming host, token or portal choice cannot select the deployment.
export const faithnetNetwork = {
  estate: 'faithnet', chainId: 34348, home: 'https://www.faithnet.me', runtime: networkHost,
  workspace: '0x5e2c7f46e93e5f7fc4fbce977b6fa16fc8be400d',
  governor: '0x146295f679bc52b92ce26bfdcca23bbca8de68a8',
} as const;
export const ap3Network = {
  estate: 'ap3-estate', chainId: 3436996, home: 'https://ap3.agenticprimitives.net',
  runtime: 'https://ap3-estate-runtime.richardpedersen3.workers.dev',
  workspace: '0xf74f304806545766992bf6bc535314e934e0cd18',
  governor: '0xb04f585842432dde73fe6ab60c878595dfd9ef22',
} as const;
export type NetworkSite = typeof faithnetNetwork | typeof ap3Network;
export function networkSite(env: { ESTATE_ID?: string; CHAIN_ID?: string }): NetworkSite | null {
  return [faithnetNetwork, ap3Network].find(site => site.estate === env.ESTATE_ID && String(site.chainId) === env.CHAIN_ID) ?? null;
}
export const mandateLifetime = 30 * 24 * 60 * 60 * 1_000;
export const challengeLifetime = 10 * 60 * 1_000;
export interface NetworkMandate {
  owner: Address;
  endpoint: string;
  keyId: string;
  publicKey: string;
  validFrom: number;
  expiresAt: number;
  publicClaims?: Hex[];
  signature: Hex;
}

/** The account explicitly delegates only this context, service, key and scope.
 * The service grant to read/write one private record is checked separately. */
export function mandateData(chainId: number, mandate: Omit<NetworkMandate, 'signature'>) {
  const { owner, endpoint, keyId, publicKey, validFrom, expiresAt } = mandate;
  return {
    domain: { name: 'AP Network', version: '1', chainId, verifyingContract: owner },
    primaryType: 'NetworkMandate',
    types: {
      NetworkMandate: [
        { name: 'owner', type: 'address' },
        { name: 'app', type: 'string' },
        { name: 'origin', type: 'string' },
        { name: 'scope', type: 'string' },
        { name: 'endpoint', type: 'string' },
        { name: 'keyId', type: 'string' },
        { name: 'publicKey', type: 'string' },
        { name: 'publicClaims', type: 'bytes32[]' },
        { name: 'validFromMs', type: 'uint64' },
        { name: 'expiresAtMs', type: 'uint64' },
      ],
    },
    message: {
      owner,
      app: context,
      origin,
      scope:
        'personal network v1: view, resolve, search, profile, connect, accept, withdraw, block, unblock, disclosure, answer permitted peer queries',
      endpoint,
      keyId,
      publicKey,
      publicClaims: mandate.publicClaims ?? [],
      validFromMs: BigInt(validFrom),
      expiresAtMs: BigInt(expiresAt),
    },
  } as const;
}
