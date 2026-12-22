// D-P0-1. Verify a proposed add-only enrollment before an operator writes a binding.
// The command checks scoped inventories and retained history. It neither derives nor installs anything.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { inspect, readPrivate } from './verify-oidc-recovery.mjs';
import { inspectNamespace, sameTable } from './verify-oidc-namespace.mjs';

export function verifyEnrollment(expected, baseline, current, approved, rederived, namespace) {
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

  // A missing current-factory row is not evidence of first registration.
  // Require all retained history at the same cutoff, including earlier key formats.
  let history = new Map();
  if (newEstate === true) {
    assert(namespace === undefined && expected.namespaceSha256 === undefined);
  } else {
    const retained = inspectNamespace(namespace, expected);
    sameTable(retained.active, before.bindings);
    history = retained.all;
  }
  const subjects = new Set([...history.keys()].map(key => key.slice(-64)));
  const accounts = new Set(history.values());
  for (const [key, account] of before.bindings) {
    assert(now.bindings.get(key) === account && after.bindings.get(key) === account);
  }
  for (const [key, account] of delta.bindings) {
    assert(!before.bindings.has(key) && !subjects.has(key.slice(-64))
      && !accounts.has(account) && after.bindings.get(key) === account);
    accounts.add(account);
  }
  return { check: 'offline-oidc-additions', existing: count, additions: added, total: count + added,
    baseline: before.sha256, approved: delta.sha256, current: now.sha256, rederived: after.sha256,
    retainedRowsChecked: history.size, approvalAuthenticated: false, independentDerivationVerified: false,
    accountAccessVerified: false, fullRecoveryVerified: false, authorizedToWrite: false };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    const newEstate = args[0] === '--new-estate';
    if (newEstate) args.shift();
    const [estate, chain, factory, count, sha256, added, approvalSha256, ...files] = args;
    assert(files.length === (newEstate ? 4 : 8));
    const [chainOnly, unscoped, namespaceSha256, namespace] = files.slice(4);
    const numbers = newEstate ? [chain, count, added] : [chain, count, added, chainOnly, unscoped];
    assert(numbers.every(n => /^(?:0|[1-9][0-9]*)$/.test(n)));
    const expected = { estate, chainId: Number(chain), factory, count: Number(count), sha256,
      added: Number(added), approvalSha256, newEstate, chainOnly: Number(chainOnly), unscoped: Number(unscoped), namespaceSha256 };
    const inputs = files.slice(0, 4).map(readPrivate);
    if (!newEstate) inputs.push(readPrivate(namespace));
    console.log(JSON.stringify(verifyEnrollment(expected, ...inputs)));
  } catch {
    console.error('Enrollment evidence incomplete or inconsistent. Keep the identity map unchanged.');
    process.exitCode = 1;
  }
}
