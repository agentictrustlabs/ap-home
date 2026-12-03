// aims-w2 brief H4 — the product's one signature read classifies the address first (spec 448 §0, spec 450 review M-3).
// Real signatures (viem keys), the real Ring-0 verifier behind the helper; the only stand-in is the chain's two reads,
// and the twin's attached code ANSWERS THE MAGIC VALUE for anything — the case the rule exists for.
import { describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { keccak256, toHex, type Address, type Hex } from 'viem';
import { classifiedSignatureVerifier, verifySignatureClassified, isErc6492Signature } from '@ap-home/shared/classified-signature';

const MAGIC = '0x1626ba7e';
const USV = '0x00000000000000000000000000000000000000Aa' as Address;
const digest = keccak256(toHex('aims-w2 H4'));

function chain(codeOf: Record<string, Hex | undefined>) {
  const asked: { address: string; functionName: string }[] = [];
  return {
    asked,
    client: {
      getCode: async ({ address }: { address: Address }) => codeOf[address.toLowerCase()],
      readContract: async (a: never) => {
        const { address, functionName } = a as unknown as { address: string; functionName: string };
        asked.push({ address, functionName });
        return functionName === 'isValidSignature' ? MAGIC : true; // attached code / validator say "yes" to everything
      },
    },
  };
}

describe('H4 classified signature read', () => {
  it('a designator is judged by its own key: a stranger\'s signature is refused although its attached code answers the magic value', async () => {
    const holder = privateKeyToAccount(generatePrivateKey());
    const stranger = privateKeyToAccount(generatePrivateKey());
    const designator = ('0xef0100' + '11'.repeat(20)) as Hex; // 23 bytes
    const c = chain({ [holder.address.toLowerCase()]: designator });
    const forged = await stranger.sign({ hash: digest });
    expect(await verifySignatureClassified(c.client, { signer: holder.address, digest, signature: forged }, { usv: USV })).toBe(false);
    expect(c.asked).toEqual([]); // neither the attached code nor the validator was asked
    // NEGATIVE TWIN: the holder's own ECDSA counts.
    const own = await holder.sign({ hash: digest });
    expect(await verifySignatureClassified(c.client, { signer: holder.address, digest, signature: own }, { usv: USV })).toBe(true);
    expect(c.asked).toEqual([]);
  });

  it('a contract account answers by ERC-1271 on itself — never the validator', async () => {
    const sa = '0x00000000000000000000000000000000000000Cc' as Address;
    const c = chain({ [sa.toLowerCase()]: '0x6080604052' });
    expect(await classifiedSignatureVerifier(c.client, { usv: USV }).verifyHash({ address: sa, hash: digest, signature: '0x01' })).toBe(true);
    expect(c.asked).toEqual([{ address: sa, functionName: 'isValidSignature' }]);
  });

  it('no code: ECDSA, and only an ERC-6492 signature reaches the validator', async () => {
    const eoa = privateKeyToAccount(generatePrivateKey());
    const c = chain({});
    const other = privateKeyToAccount(generatePrivateKey());
    expect(await verifySignatureClassified(c.client, { signer: eoa.address, digest, signature: await other.sign({ hash: digest }) }, { usv: USV })).toBe(false);
    expect(c.asked).toEqual([]);
    const wrapped = ('0x' + 'ab'.repeat(40) + '6492'.repeat(16)) as Hex;
    expect(isErc6492Signature(wrapped)).toBe(true);
    expect(await verifySignatureClassified(c.client, { signer: eoa.address, digest, signature: wrapped }, { usv: USV })).toBe(true);
    expect(c.asked).toEqual([{ address: USV, functionName: 'isValidSig' }]);
    // NEGATIVE TWIN: the same 6492 signature over a designator is NOT sent to the validator.
    const d = chain({ [eoa.address.toLowerCase()]: ('0xef0100' + '22'.repeat(20)) as Hex });
    expect(await verifySignatureClassified(d.client, { signer: eoa.address, digest, signature: wrapped }, { usv: USV })).toBe(false);
    expect(d.asked).toEqual([]);
  });

  it('a code read that fails has no voice', async () => {
    const client = { getCode: async () => { throw new Error('rpc'); }, readContract: async () => MAGIC };
    expect(await verifySignatureClassified(client, { signer: USV, digest, signature: '0x01' })).toBe(false);
  });
});
