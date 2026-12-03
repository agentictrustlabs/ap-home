// aims-w2 review F9: a STORED ERC-6492-wrapped signature (made while the signer's account was counterfactual) reaching an
// account that is now DEPLOYED. The classified verifier sends it to the account's own ERC-1271 (`isValidSignature`)
// unchanged, not to the UniversalSignatureValidator. That is right only if the account unwraps the envelope itself.
// Established from Ring 0's generation-4 source (packages/contracts/src/AgentAccount.sol `isValidSignature`: a signature
// ending in the 32-byte 0x6492… suffix is abi-decoded as (factory, factoryCalldata, inner) and `inner` is validated;
// Ring 0's forge test `test_isValidSignature_erc6492WrappedSig_unwraps` passes) and from the implementation deployed on
// faithchain (its bytecode carries the 0x6492… constant). So no re-routing: this pins the routing with a REAL wrapped
// signature — a real secp256k1 signature wrapped by viem's ERC-6492 serializer — against an account whose
// `isValidSignature` does what the gen-4 source does (unwrap, then recover against its custodian).
import { describe, it, expect } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { decodeAbiParameters, recoverAddress, serializeErc6492Signature, type Address, type Hex } from 'viem';
import { verifySignatureClassified } from '@ap-home/shared/classified-signature';

const custodian = privateKeyToAccount(`0x${'c3'.repeat(32)}`);
const ACCOUNT = '0x3d5d90c8f34cdb2af7fbf056b9a131e201421bd3' as Address;
const USV = '0x' + '9'.repeat(40) as Address;
const FACTORY = '0x' + 'fa'.repeat(20) as Address;
const HASH = `0x${'ab'.repeat(32)}` as Hex;
const MAGIC = '6492649264926492649264926492649264926492649264926492649264926492';

/** AgentAccount.isValidSignature (gen 4), the ECDSA branch: strip a 6492 envelope, then recover against the custodian. */
async function accountIsValidSignature(hash: Hex, signature: Hex): Promise<Hex> {
  let inner = signature;
  if (signature.toLowerCase().endsWith(MAGIC)) inner = decodeAbiParameters([{ type: 'address' }, { type: 'bytes' }, { type: 'bytes' }], `0x${signature.slice(2, -64)}`)[2];
  if (inner.length !== 132) return '0xffffffff';
  return (await recoverAddress({ hash, signature: inner })) === custodian.address ? '0x1626ba7e' : '0xffffffff';
}
function chain(code: Hex | undefined) {
  const calls: string[] = [];
  return {
    calls,
    client: {
      getCode: async () => code,
      readContract: async (a: { address: Address; functionName: string; args: readonly unknown[] }) => {
        calls.push(`${a.functionName}@${a.address.toLowerCase()}`);
        if (a.functionName === 'isValidSignature' && a.address.toLowerCase() === ACCOUNT) return accountIsValidSignature(a.args[0] as Hex, a.args[1] as Hex);
        if (a.functionName === 'isValidSig' && a.address === USV) return true;
        throw new Error(`no answer for ${a.functionName}`);
      },
    },
  };
}

describe('F9 — a stored ERC-6492 signature reaching a deployed gen-4 account', () => {
  it('is judged by the ACCOUNT, which unwraps it: the real wrapped signature verifies, and the validator is never asked', async () => {
    const inner = await custodian.sign({ hash: HASH });
    const wrapped = serializeErc6492Signature({ address: FACTORY, data: '0xdeadbeef', signature: inner });
    expect(wrapped.toLowerCase().endsWith(MAGIC)).toBe(true);
    const c = chain('0x60806040527f360894a1');
    expect(await verifySignatureClassified(c.client as never, { signer: ACCOUNT, digest: HASH, signature: wrapped }, { usv: USV })).toBe(true);
    expect(c.calls).toEqual([`isValidSignature@${ACCOUNT}`]);
  });
  it('NEGATIVE TWIN: the same envelope around ANOTHER key\'s signature is refused by the account', async () => {
    const other = privateKeyToAccount(`0x${'d4'.repeat(32)}`);
    const wrapped = serializeErc6492Signature({ address: FACTORY, data: '0xdeadbeef', signature: await other.sign({ hash: HASH }) });
    const c = chain('0x60806040527f360894a1');
    expect(await verifySignatureClassified(c.client as never, { signer: ACCOUNT, digest: HASH, signature: wrapped }, { usv: USV })).toBe(false);
    expect(c.calls).not.toContain(`isValidSig@${USV}`);
  });
  it('a COUNTERFACTUAL signer (no code yet) still goes to the validator, as before', async () => {
    const wrapped = serializeErc6492Signature({ address: FACTORY, data: '0xdeadbeef', signature: await custodian.sign({ hash: HASH }) });
    const c = chain(undefined);
    expect(await verifySignatureClassified(c.client as never, { signer: ACCOUNT, digest: HASH, signature: wrapped }, { usv: USV })).toBe(true);
    expect(c.calls).toEqual([`isValidSig@${USV}`]);
  });
});
