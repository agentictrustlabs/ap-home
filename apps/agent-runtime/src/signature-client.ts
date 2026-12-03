// A product dep bag that offers `readContract` (and, since aims-w2 H4, `getCode`) as the one client the classified
// signature read takes. A bag that offers no `getCode` has no way to know an address's class, so it has no voice: the
// read throws inside the helper and the helper answers false (fail closed) — never a guess that the address is a key.
import type { Address, Hex } from 'viem';
import type { ClassifiedSignatureClient } from '@ap-home/shared/classified-signature';

export interface SignatureDeps {
  readContract: (args: { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[] }) => Promise<unknown>;
  getCode?: (args: { address: Address }) => Promise<Hex | undefined>;
}

export function signatureClientOf(deps: SignatureDeps): ClassifiedSignatureClient {
  return {
    getCode: (a) => (deps.getCode ? deps.getCode({ address: a.address }) : Promise.reject(new Error('no getCode on this dependency bag'))),
    readContract: (a) => deps.readContract(a as never),
  };
}
