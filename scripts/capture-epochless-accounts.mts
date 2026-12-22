#!/usr/bin/env -S npx tsx
// CAPTURE — the on-chain facts behind "an account whose implementation has no custody epoch" (w2 deploy defect 1).
//
// READ-ONLY. Every request is eth_chainId / eth_getBlockByNumber / eth_getCode / eth_call / eth_getStorageAt; nothing is
// sent, signed on chain or written. One fixed fixture digest is signed LOCALLY with a demo persona's key from
// the operator-selected ROSTER file so the recorded `isValidSig` answer is a real one; no
// key is printed or written — only the signature over the fixture digest, which authorizes nothing.
//
// Records, keyed by the exact JSON-RPC request the real reader makes (method + params, pinned to one block), every
// response as the node returned it — a revert is kept as its `error` object, byte for byte. The tests replay it
// through the REAL viem transport, so viem's own error classification runs on the node's real answer.
//
//   npx tsx scripts/capture-epochless-accounts.mts [--rpc https://a2a.faithnet.ai/rpc] [--slot-rpc <origin>]
//
// The public estate RPC refuses eth_getStorageAt; the ERC-1967 implementation slot is read from `--slot-rpc` (the
// chain's RPC origin), same chain id checked, and recorded beside — it is a fact for the reader of the fixture, not a
// response the reader under test ever asks for.
import { privateRosterPath } from './lib/private-roster.js';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { encodeFunctionData, keccak256, parseAbi, toHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { encodeTimestampTerms, hashDelegation, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';

const arg = (k: string, d?: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const RPC = arg('--rpc', 'https://a2a.faithnet.ai/rpc')!;
const SLOT_RPC = arg('--slot-rpc', 'https://faithchain-rpc.agentkg.io')!;
const OUT = 'apps/shared/fixtures/faithnet-epochless-accounts.json';

// faithnet (apps/vault/wrangler.toml [env.faithnet.vars]).
const USV = '0x0B4B34b21a4E396489344cDFEe1d15F3EDE7AE4E';
const DM = '0x3BBeCcC7a52E1CE04a3BF7E7404D3BCBF566C490';
const TIMESTAMP_ENFORCER = '0x5A11D8ff4E5Ef341c66C98dFD2441b5858d8e293';
// A bounded window (the Home refuses an uncaveated delegation): from the capture, five years — the fixture outlives the tests.
const NOW_S = Math.floor(Date.now() / 1000);
const WINDOW = { enforcer: TIMESTAMP_ENFORCER as Hex, terms: encodeTimestampTerms(NOW_S - 3600, NOW_S + 5 * 365 * 86400), args: '0x' as Hex };
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const ABI = parseAbi([
  'function custodyEpoch() view returns (uint256)',
  'function isValidSig(address signer, bytes32 hash, bytes sig) view returns (bool)',
  'function isRevoked(bytes32 delegationHash) view returns (bool)',
]);

const personas = JSON.parse(readFileSync(privateRosterPath(process.env.ROSTER), 'utf8')) as Record<string, { eoaPrivateKey?: string }>;
const keyOf = (p: string) => { const k = personas[p]?.eoaPrivateKey; if (!k) throw new Error(`no roster key for ${p}`); return k as Hex; };

// Accounts: two AFFECTED (generation-1 implementation) with a roster custodian, one more affected with none, one UNAFFECTED.
const ACCOUNTS: Array<{ label: string; address: string; affected: boolean; persona?: string }> = [
  { label: 'pokersite (Poker Site — Pokernight)', address: '0x52b28B0AF0f0e52378651a156A43Cf1044966976', affected: true, persona: 'pokersite' },
  { label: 'demo-admin (writings publisher, pre-reset)', address: '0x6142b0fca982f6701cf2248bf368ab44a48c5725', affected: true, persona: 'demo-admin' },
  { label: 'demo-publisher', address: '0x9ee4ef0ed601b2f006dea1af10fa9eabe80aa1a5', affected: true },
  { label: 'alice.me (generation 4)', address: '0x3d5d90c8f34cdb2af7fbf056b9a131e201421bd3', affected: false, persona: 'alice' },
];

const DIGEST = keccak256(toHex('ap-home fixture: an account with no custody epoch (w2 defect 1)'));
// A delegation hash nobody revoked, for the isRevoked read (the revoked twin flips this recorded answer in the test).
const DELEGATION_HASH = keccak256(toHex('ap-home fixture: a delegation hash for the isRevoked read'));

let id = 1;
async function rpc(url: string, method: string, params: unknown[]) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }) });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  return (await res.json()) as { result?: unknown; error?: unknown };
}

const chainId = (await rpc(RPC, 'eth_chainId', [])).result as string;
const slotChain = (await rpc(SLOT_RPC, 'eth_chainId', [])).result as string;
if (chainId !== slotChain) throw new Error(`--slot-rpc is chain ${slotChain}, the estate RPC is ${chainId}`);
const head = (await rpc(RPC, 'eth_getBlockByNumber', ['latest', false])).result as { number: Hex; hash: Hex };
const block = head.number;
const responses: Record<string, { result?: unknown; error?: unknown }> = {};
const record = async (method: string, params: unknown[]) => {
  const r = await rpc(RPC, method, params);
  responses[`${method}|${JSON.stringify(params).toLowerCase()}`] = r.error !== undefined ? { error: r.error } : { result: r.result };
  return r;
};
// The reader's own block read (getBlock latest), answered from this one recorded head.
responses['eth_getBlockByNumber|["latest",false]'] = { result: head };

const call = (to: string, data: Hex) => record('eth_call', [{ data, to: to.toLowerCase() }, block]);
const accounts = [] as unknown[];
for (const a of ACCOUNTS) {
  const addr = a.address.toLowerCase();
  const code = (await record('eth_getCode', [addr, block])).result as Hex;
  await record('eth_getCode', [addr, 'latest']); // the Home's isDeployed pre-check reads at `latest`
  const epoch = await call(addr, encodeFunctionData({ abi: ABI, functionName: 'custodyEpoch' }));
  const impl = (await rpc(SLOT_RPC, 'eth_getStorageAt', [addr, IMPL_SLOT, block])).result as Hex;
  const sigs: Record<string, Hex> = {};
  const answers: Record<string, unknown> = {};
  let delegation: Record<string, unknown> | undefined;
  if (a.persona) {
    // A real delegation from the account, signed by its roster custodian over the real EIP-712 digest (faithnet's chain +
    // DelegationManager), to a fixture session key. Never submitted anywhere: its signature and revocation are READ.
    const sessionKey = privateKeyToAccount(keccak256(toHex(`ap-home fixture session key ${addr}`)));
    const d: Delegation = { delegator: addr as Hex, delegate: sessionKey.address, authority: ROOT_AUTHORITY, caveats: [WINDOW], salt: 4242n, signature: '0x' };
    const hash = hashDelegation(d, Number(chainId), DM);
    d.signature = await privateKeyToAccount(keyOf(a.persona)).sign({ hash });
    const v = await call(USV, encodeFunctionData({ abi: ABI, functionName: 'isValidSig', args: [addr as Hex, hash, d.signature] }));
    await call(DM, encodeFunctionData({ abi: ABI, functionName: 'isRevoked', args: [hash] }));
    delegation = { ...d, salt: d.salt.toString(), hash, isValidSig: v.result ?? v.error };
    const k = privateKeyToAccount(keyOf(a.persona));
    sigs.custodian = await k.sign({ hash: DIGEST });
    // A signature by a key that custodies nothing (deterministic, derived from a label — not a secret).
    sigs.stranger = await privateKeyToAccount(keccak256(toHex(`ap-home fixture stranger ${addr}`))).sign({ hash: DIGEST });
    for (const [which, sig] of Object.entries(sigs)) {
      const r = await call(USV, encodeFunctionData({ abi: ABI, functionName: 'isValidSig', args: [addr as Hex, DIGEST, sig] }));
      answers[which] = r.result ?? r.error;
    }
  }
  accounts.push({
    ...a, address: addr, codeBytes: (code.length - 2) / 2, codeKeccak: keccak256(code),
    erc1967Implementation: `0x${impl.slice(-40)}`,
    custodyEpochResponse: epoch.error !== undefined ? { error: epoch.error } : { result: epoch.result },
    signatures: sigs, isValidSigAnswers: answers, ...(delegation ? { delegation } : {}),
  });
}
await call(DM, encodeFunctionData({ abi: ABI, functionName: 'isRevoked', args: [DELEGATION_HASH] }));

const out = {
  _: 'Captured READ-ONLY from faithnet by scripts/capture-epochless-accounts.mts. Every JSON-RPC response the real reader asks for, as the node returned it (a revert is kept as its error object). Do not edit: re-capture.',
  estate: 'faithnet', rpc: RPC, chainId: Number(chainId), block: BigInt(block).toString(), blockHash: head.hash,
  capturedAt: new Date().toISOString(),
  contracts: { UNIVERSAL_SIGNATURE_VALIDATOR: USV, DELEGATION_MANAGER: DM },
  implementations: {
    '0x8691bfe5cd0bf532050e27d4ff0cd1f82d1ae9a7': 'generation-1 faithchain AgentAccount implementation (Ring 0 deployments-faithchain.json from 49808fcc2 until the gen-4 manifest fd4e511bf); no custodyEpoch()',
    '0x9773d1703125956c49bf125633017bd5b4178bae': 'generation-4 faithchain AgentAccount implementation (fd4e511bf); custodyEpoch() answers',
  },
  digest: DIGEST, delegationHash: DELEGATION_HASH,
  accounts, responses,
};
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`);
for (const a of accounts as Array<Record<string, unknown>>) console.log(JSON.stringify({ label: a.label, impl: a.erc1967Implementation, codeKeccak: a.codeKeccak, custodyEpoch: a.custodyEpochResponse, isValidSig: a.isValidSigAnswers }));
console.log(`block ${BigInt(block)} → ${OUT}`);
