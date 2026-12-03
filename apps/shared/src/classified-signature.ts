// The ONE signature read this product makes (spec 448 §0; spec 450 §5.2, review M-3; aims-w2 brief H4).
//
// Every "is this a valid signature by <address>?" question in the Workers and the Home server goes through here, so the
// question "what kind of address is this?" is asked first, every time:
//   - an EIP-7702 designator (exactly 23 bytes `0xef0100…`) is an EOA for every authority purpose — its own key's
//     ECDSA, recovered locally; its attached code is NEVER asked (whatever that code answers is the holder's choice);
//   - a contract account answers by ERC-1271 `isValidSignature` on the account itself, magic value only
//     (chain-state-viem `createClassifiedHashVerifier`, the Ring-0 safe injection);
//   - an address with no code: ECDSA by its key, recovered locally — EXCEPT an ERC-6492 wrapped signature (a
//     counterfactual Smart Agent that is not deployed yet), which only the estate's UniversalSignatureValidator can
//     answer (it simulates the deployment, then asks the new account). That is a dispatch by class, not a fallback:
//     a 6492 signature over a deployed or designator address is never sent to the validator.
// A failed code read answers `false` (no class, no voice — fail closed). One mechanism per class (ADR-0013).

import { createClassifiedHashVerifier } from '@agenticprimitives/chain-state-viem';
import { classifyAccountCode } from '@agenticprimitives/types';
import type { Address, Hex } from 'viem';

/** The two chain reads it needs — a viem PublicClient satisfies it. */
export interface ClassifiedSignatureClient {
  getCode(args: { address: Address; blockNumber?: bigint }): Promise<Hex | undefined>;
  readContract(args: never): Promise<unknown>;
}

export interface ClassifiedSignatureOptions {
  /** The estate's UniversalSignatureValidator — asked ONLY for an ERC-6492 signature by an address with no code. */
  usv?: Address | string | null;
}

/** The `verifyHash` port shape every Ring-0 verifier takes (agent-profile, registry-kit, agent-resolution, …). */
export interface ClassifiedSignatureVerifier {
  verifyHash(args: { address: Address; hash: Hex; signature: Hex }): Promise<boolean>;
}

/** ERC-6492's magic suffix: `0x6492` repeated to 32 bytes. */
const ERC6492_SUFFIX = '6492649264926492649264926492649264926492649264926492649264926492';

export function isErc6492Signature(signature: string): boolean {
  return typeof signature === 'string' && signature.toLowerCase().endsWith(ERC6492_SUFFIX);
}

const USV_IS_VALID_SIG_ABI = [{
  type: 'function', name: 'isValidSig', stateMutability: 'nonpayable',
  inputs: [{ name: 'signer', type: 'address' }, { name: 'hash', type: 'bytes32' }, { name: 'signature', type: 'bytes' }],
  outputs: [{ type: 'bool' }],
}] as const;

/**
 * The product's classified `verifyHash`. Pass it wherever a Ring-0 port asks for `{ verifyHash }` / `erc1271Verifier`,
 * and call `verifySignatureClassified` wherever code asked "is this signature valid for this signer?" inline.
 */
export function classifiedSignatureVerifier(client: ClassifiedSignatureClient, opts: ClassifiedSignatureOptions = {}): ClassifiedSignatureVerifier {
  const usv = typeof opts.usv === 'string' && /^0x[0-9a-fA-F]{40}$/.test(opts.usv) ? (opts.usv as Address) : null;
  return {
    async verifyHash({ address, hash, signature }) {
      let code: Hex | undefined;
      try {
        code = await client.getCode({ address });
      } catch {
        return false; // the class could not be read: no voice
      }
      const kind = classifyAccountCode(code);
      if (kind === 'none' && isErc6492Signature(signature)) {
        if (!usv) return false; // a counterfactual signature needs the validator; none is configured
        try {
          return (await client.readContract({ address: usv, abi: USV_IS_VALID_SIG_ABI, functionName: 'isValidSig', args: [address, hash, signature] } as never)) === true;
        } catch {
          return false;
        }
      }
      // The class we just read is handed to the Ring-0 verifier as-is (one code read per question).
      const once: ClassifiedSignatureClient = {
        getCode: async () => code,
        readContract: (a) => client.readContract(a),
      };
      return createClassifiedHashVerifier(once as never).verifyHash({ address, hash, signature });
    },
  };
}

/** Inline form: `await verifySignatureClassified(client, { signer, digest, signature }, { usv })`. */
export async function verifySignatureClassified(
  client: ClassifiedSignatureClient,
  args: { signer: Address | string; digest: Hex | string; signature: Hex | string },
  opts: ClassifiedSignatureOptions = {},
): Promise<boolean> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(args.signer))) return false;
  return classifiedSignatureVerifier(client, opts).verifyHash({ address: args.signer as Address, hash: args.digest as Hex, signature: args.signature as Hex });
}
