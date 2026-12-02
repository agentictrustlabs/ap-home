// WHICH CREDENTIAL SIGNED THIS? — read from the signature itself, then held to the account on chain.
//
// A session issuer verifies a challenge signature against an account (ERC-1271). That proves SOME custodian of the
// account signed; it does not say which. The credential a session names is the one that will later be asked "do you
// custody X?" (session-custody.ts), so it must be the credential that actually signed — never a credential id the
// request supplied beside the signature (custodians are public: naming one proves nothing; spec 448 rule 1, audit
// 2026-12-02 CR-5/H-15 review). AgentAccount's signature forms (AgentAccount.sol `_validateSig`):
//
//   65 bytes, or 0x00 || 65 bytes   ECDSA by a custodian EOA (raw hash, or its EIP-191 wrap)
//   0x01 || abi.encode(Assertion)   WebAuthn by the passkey whose `credentialIdDigest` the assertion carries
//   0x03                            an approved hash — no credential signed; never a sign-in
//   …ERC-6492 wrapped               unwrapped first, as the account does
import { decodeAbiParameters, hashMessage, recoverAddress, type Address, type Hex } from 'viem';

export type SigningCredential = { kind: 'passkey'; digest: Hex } | { kind: 'eoa'; address: Address };

const ERC6492_MAGIC = '6492649264926492649264926492649264926492649264926492649264926492';

const ASSERTION = [{
  type: 'tuple',
  components: [
    { name: 'authenticatorData', type: 'bytes' },
    { name: 'clientDataJSON', type: 'string' },
    { name: 'challengeIndex', type: 'uint256' },
    { name: 'typeIndex', type: 'uint256' },
    { name: 'r', type: 'uint256' },
    { name: 's', type: 'uint256' },
    { name: 'credentialIdDigest', type: 'bytes32' },
  ],
}] as const;

function unwrap6492(sig: Hex): Hex {
  const s = sig.toLowerCase();
  if (s.length >= 2 + 64 && s.endsWith(ERC6492_MAGIC)) {
    try {
      const [, , inner] = decodeAbiParameters([{ type: 'address' }, { type: 'bytes' }, { type: 'bytes' }], `0x${s.slice(2, -64)}` as Hex);
      return inner as Hex;
    } catch { return '0x'; }
  }
  return sig;
}

/** The CANDIDATE credentials a signature can have come from, read from its bytes alone (nothing verified yet). An
 *  ECDSA signature yields the two addresses the account would test (raw hash, then the EIP-191 wrap); a WebAuthn one
 *  the passkey id its assertion names; an approved-hash sentinel or an unknown form yields none. */
export async function candidateCredentials(hash: Hex, signature: Hex): Promise<SigningCredential[]> {
  if (!/^0x([0-9a-fA-F]{2})*$/.test(signature)) return [];
  const sig = unwrap6492(signature);
  const bytes = (sig.length - 2) / 2;
  const first = bytes > 0 ? parseInt(sig.slice(2, 4), 16) : -1;
  let ecdsa: Hex | null = null;
  if (bytes === 65) ecdsa = sig;
  else if (bytes === 66 && first === 0x00) ecdsa = `0x${sig.slice(4)}` as Hex;
  if (ecdsa) {
    const out: SigningCredential[] = [];
    for (const h of [hash, hashMessage({ raw: hash })]) {
      try { out.push({ kind: 'eoa', address: (await recoverAddress({ hash: h, signature: ecdsa })).toLowerCase() as Address }); } catch { /* not recoverable under this wrap */ }
    }
    return out;
  }
  if (first === 0x01) {
    try {
      const [a] = decodeAbiParameters(ASSERTION, `0x${sig.slice(4)}` as Hex);
      return [{ kind: 'passkey', digest: (a.credentialIdDigest as Hex).toLowerCase() as Hex }];
    } catch { return []; }
  }
  return [];
}

export interface CustodyReads {
  isCustodian(account: Address, address: Address): Promise<boolean>;
  hasPasskey(account: Address, credentialIdDigest: Hex): Promise<boolean>;
}

/** The credential that signed `hash` for `account`, held to the account on chain: an EOA candidate counts only when
 *  it IS a custodian of `account`; a passkey candidate only when `account` holds that passkey. The caller has already
 *  verified the signature itself against `account` (ERC-1271) — this names which custodian made it. Null when no
 *  candidate holds (a refusal: the session would otherwise name a credential nobody proved). */
export async function signingCredential(reads: CustodyReads, account: Address, hash: Hex, signature: Hex): Promise<SigningCredential | null> {
  for (const c of await candidateCredentials(hash, signature)) {
    const holds = c.kind === 'eoa' ? await reads.isCustodian(account, c.address) : await reads.hasPasskey(account, c.digest);
    if (holds) return c;
  }
  return null;
}
