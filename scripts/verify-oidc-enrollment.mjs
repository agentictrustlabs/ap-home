// D-P0-1. Verify a proposed add-only enrollment before an operator writes a binding.
// The command reads scoped inventories only. It neither derives nor installs anything.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { inspect, readPrivate } from './verify-oidc-recovery.mjs';

export function verifyEnrollment(expected, baseline, current, approved, rederived) {
  const { estate, chainId, factory, count, added, sha256, approvalSha256, newEstate } = expected;
  assert(typeof estate === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(estate));
  assert(Number.isSafeInteger(chainId) && chainId > 0);
  assert(typeof factory === 'string' && /^0x[0-9a-fA-F]{40}$/.test(factory) && !/^0x0{40}$/.test(factory));
  assert(Number.isSafeInteger(count) && count >= 0 && (count === 0) === (newEstate === true));
  assert(Number.isSafeInteger(added) && added > 0 && Number.isSafeInteger(count + added));
  const before = inspect(baseline, 'baseline', expected);
  const now = inspect(current, 'current', expected);
  const delta = inspect(approved, 'approved', { ...expected, count: added });
  const after = inspect(rederived, 'rederived', { ...expected, count: count + added });
  assert(before.sha256 === sha256 && delta.sha256 === approvalSha256);
  assert(now.capturedAt >= before.capturedAt && delta.capturedAt >= before.capturedAt);
  assert(after.capturedAt >= delta.capturedAt && after.capturedAt >= now.capturedAt);

  const accounts = new Set(before.bindings.values());
  for (const [key, account] of before.bindings) {
    assert(now.bindings.get(key) === account && after.bindings.get(key) === account);
  }
  for (const [key, account] of delta.bindings) {
    assert(!before.bindings.has(key) && !accounts.has(account) && after.bindings.get(key) === account);
    accounts.add(account);
  }
  return { check: 'offline-oidc-additions', existing: count, additions: added, total: count + added,
    baseline: before.sha256, approved: delta.sha256, current: now.sha256, rederived: after.sha256 };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    const newEstate = args[0] === '--new-estate';
    if (newEstate) args.shift();
    const [estate, chain, factory, count, sha256, added, approvalSha256, ...files] = args;
    assert(files.length === 4 && [chain, count, added].every(n => /^(?:0|[1-9][0-9]*)$/.test(n)));
    const expected = { estate, chainId: Number(chain), factory, count: Number(count), sha256,
      added: Number(added), approvalSha256, newEstate };
    console.log(JSON.stringify(verifyEnrollment(expected, ...files.map(readPrivate))));
  } catch {
    console.error('Enrollment evidence incomplete or inconsistent. Keep the identity map unchanged.');
    process.exitCode = 1;
  }
}
