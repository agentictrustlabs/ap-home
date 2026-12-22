// Prepare unsigned mode-0 self-recovery calls only. Never open a key, submit
// a transaction, contact an RPC or mutate a subject map.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildExecuteBatchCallData, buildSelfRecoveryBatch } from '@agenticprimitives/agent-account';
import { recoveryManifest } from '../apps/agent-runtime/src/custody-oidc-recovery.js';
import { hash, inspect, readPrivate } from './verify-oidc-recovery.mjs';

export function prepareRecovery(expected: { estate: string; chainId: number; factory: string; generation: number;
  count: number; baselineSha256: string; approvalSha256: string }, baseline: Buffer, approval: Buffer) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(expected.estate) || !Number.isSafeInteger(expected.count) || expected.count <= 0
    || hash(baseline) !== expected.baselineSha256 || hash(approval) !== expected.approvalSha256) {
    throw new Error('Mismatched recovery evidence.');
  }
  const manifest = recoveryManifest({ CHAIN_ID: String(expected.chainId), CONTRACTS_GENERATION: String(expected.generation),
    AGENT_ACCOUNT_FACTORY: expected.factory, OIDC_RECOVERY_APPROVALS: new TextDecoder('utf-8', { fatal: true }).decode(approval) });
  if (!manifest) throw new Error('Approval missing.');
  const { bindings } = inspect(baseline, 'baseline', expected);
  const prefix = 'oidc-sa:' + expected.chainId + ':' + expected.factory.toLowerCase() + ':';
  const held = new Set(bindings.values());
  const proposals = manifest.entries.map(({ account, original, replacement, digest }) => {
    if (bindings.get(prefix + digest) !== account.toLowerCase() || held.has(replacement.toLowerCase())
      || held.has(original.toLowerCase())) throw new Error('Account differs from the original scope.');
    const calls = buildSelfRecoveryBatch({ scheme: { generation: manifest.generation, account },
      add: { kind: 'custodian', address: replacement }, retire: { kind: 'custodian', address: original } });
    return { account, original, replacement, calls: calls.map(({ to, data }) => ({ to, data, value: '0' })),
      callData: buildExecuteBatchCallData(calls) };
  });
  return { kind: 'unsigned-oidc-recovery', chainId: expected.chainId, factory: expected.factory,
    generation: expected.generation, approvalSha256: expected.approvalSha256, proposals };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const [estate, chain, factory, generation, count, baselineSha256, approvalSha256, baseline, approval, ...extra] = process.argv.slice(2);
    if (!approval || extra.length || ![chain, generation, count].every(n => /^[1-9][0-9]*$/.test(n))) throw new Error();
    const result = prepareRecovery({ estate, chainId: Number(chain), factory, generation: Number(generation),
      count: Number(count), baselineSha256, approvalSha256 }, readPrivate(baseline), readPrivate(approval));
    writeFileSync(join(dirname(approval), 'unsigned-recovery.json'), JSON.stringify(result) + '\n', { mode: 0o600, flag: 'wx' });
    console.log(JSON.stringify({ unsignedProposals: result.proposals.length, authorityVerified: false, authorizedToWrite: false }));
  } catch {
    console.error('Recovery preparation refused. Check private pins, permissions and output location.');
    process.exitCode = 1;
  }
}
