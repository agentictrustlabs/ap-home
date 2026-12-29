/**
 * PERMISSIONS KEPT IN FILES, UNDER NEW CONTRACTS. A federation's operator keeps some permissions as files (who may publish
 * an estate's roots, who may read one vault collection). A contract move ends each of them. This signs each again with the
 * owner's key held here: same two parties, same limits, same end. One that was withdrawn or has ended is left alone, and
 * nothing is written unless the account accepts the signature on chain. The file before is kept beside it.
 *
 *   NEXT_PUBLIC_CHAIN_ID=… NEXT_PUBLIC_DEPLOYMENT=… RPC_URL=… KEY_FILES=a.json,b.json npx tsx scripts/chain-upgrade/resign-files.mts <file.json> … [--run]
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hashDelegation, type Delegation } from '@agenticprimitives/delegation';
import { createPublicClient, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CHAIN_ID, CONTRACTS, MOVED_CONTRACTS, PREVIOUS_PERMISSIONS } from '../../apps/home/src/lib/chain';
import { accepted, stillGiven, underCurrentContracts, type PermissionReader } from '../../apps/home/src/lib/renewed-permission';

const files = process.argv.slice(2).filter((a) => !a.startsWith('--')), run = process.argv.includes('--run');
if (!PREVIOUS_PERMISSIONS) throw new Error('this deployment record names no earlier generation');
const reader = createPublicClient({ transport: http(process.env.RPC_URL!) }), at = { reader: reader as unknown as PermissionReader, chainId: CHAIN_ID };
const keys = new Map(process.env.KEY_FILES!.split(',').flatMap((f) => Object.values(JSON.parse(readFileSync(f, 'utf8')) as Record<string, { eoaPrivateKey?: Hex }>)).flatMap((p) => { if (!p.eoaPrivateKey) return []; const k = privateKeyToAccount(p.eoaPrivateKey); return [[k.address, k] as const]; }));
const owners = new Map<string, Promise<ReturnType<typeof privateKeyToAccount> | null>>();
const ownerOf = (a: Address) => { const k = a.toLowerCase(); if (!owners.has(k)) owners.set(k, (async () => { for (const [address, key] of keys) if (await reader.readContract({ address: a, abi: parseAbi(['function isCustodian(address) view returns (bool)']), functionName: 'isCustodian', args: [address] })) return key; return null; })()); return owners.get(k)!; };
const lc = (v: unknown) => String(v).toLowerCase(); let failed = 0;

for (const f of files) {
  const doc = JSON.parse(readFileSync(f, 'utf8')); let changed = 0;
  const visit = async (o: any, path: string): Promise<void> => {
    if (!o || typeof o !== 'object') return;
    if (o.delegator && Array.isArray(o.caveats) && o.signature) {
      const next = underCurrentContracts(o, MOVED_CONTRACTS); if (!next) { console.log(`same     ${path}`); return; }
      if (!(await stillGiven(o, { ...at, previousManager: PREVIOUS_PERMISSIONS!.manager, previousTimestamp: PREVIOUS_PERMISSIONS!.timestamp }))) { console.log(`left     ${path}: it had ended or was withdrawn`); return; }
      const key = await ownerOf(o.delegator); if (!key) { failed++; console.log(`FAILED   ${path}: no owner's key here`); return; }
      if (!run) { console.log(`would    ${path}`); return; }
      const hash = hashDelegation({ ...next, salt: BigInt(next.salt) } as unknown as Delegation, CHAIN_ID, CONTRACTS.delegationManager as Address);
      const signed = { ...next, signature: await key.signMessage({ message: { raw: hash } }) };
      if (!(await accepted(signed, { ...at, manager: CONTRACTS.delegationManager as Address }))) { failed++; console.log(`FAILED   ${path}: the account did not accept it`); return; }
      const before = hashDelegation({ ...o, salt: BigInt(o.salt) } as Delegation, CHAIN_ID, PREVIOUS_PERMISSIONS!.manager);
      Object.assign(o, signed); replaced.set(lc(before), hash); changed++; console.log(`signed   ${path}`); return;
    }
    for (const [k, v] of Object.entries(o)) await visit(v, `${path}/${k}`);
  };
  const replaced = new Map<string, string>(); await visit(doc, f.split('/').pop()!);
  if (!changed) continue;
  // What the file says ABOUT the permission: its digest, and the contracts it was signed for.
  const settle = (o: any): void => { if (!o || typeof o !== 'object' || (o.delegator && o.caveats)) return; for (const [k, v] of Object.entries(o)) { if (typeof v === 'string') o[k] = replaced.get(lc(v)) ?? MOVED_CONTRACTS.get(lc(v)) ?? v; else settle(v); } };
  settle(doc); const kept = f.replace(/\.json$/, '.before-move.json'); if (!existsSync(kept)) copyFileSync(f, kept);
  writeFileSync(f, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
}
process.exit(failed ? 1 : 0);
