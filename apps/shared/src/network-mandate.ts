import type { Address, Hex } from 'viem';

export const context = 'saltexchange';
export const origin = 'https://saltexchange.faithnet.town';
export const networkHost = 'https://a2a.faithnet.io';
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
