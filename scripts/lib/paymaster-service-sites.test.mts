// EVERY USEROP THE ESTATE BUILD SENDS ASKS THE TOWN'S PAYMASTER SERVICE WHEN THE TOWN SAYS SO (ERC-7677).
// The build's chain steps build sponsored operations in four places; each wraps its client in `withPaymasterService`
// with the town's setting (resolveTown sets PAYMASTER_SERVICE from the signed record; the libraries are handed it), so
// none is left sending unsigned operations to a paymaster out of dev mode. The wrapper's behaviour is tested with the
// runtime's (apps/agent-runtime/test/paymaster-service.test.ts); this holds each call site to it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const SITES: Record<string, RegExp> = {
  'add-estate-agent.mts': /setting: paymasterServiceOf\(process\.env\)/,
  'rotate-custodian.mts': /setting: paymasterServiceOf\(process\.env\)/,
  'lib/estate-registry-agent.mts': /setting: input\.paymasterService/,
  'lib/estate-treasury-chain.mts': /setting: input\.paymasterService/,
};

test('each of the build\'s userOp builders is the town\'s paymaster service\'s client', () => {
  for (const [f, setting] of Object.entries(SITES)) {
    const src = read(f);
    const clients = [...src.matchAll(/new AgentAccountClient\(/g)].length;
    const wrapped = [...src.matchAll(/withPaymasterService\(new AgentAccountClient\(/g)].length;
    assert.ok(clients >= 1, `${f} builds no client any more: update this test`);
    assert.equal(wrapped, clients, `${f}: an AgentAccountClient that the paymaster service does not wrap`);
    assert.match(src, setting, `${f}: the setting is not the town's`);
  }
});

test('the build hands the libraries the town\'s setting, said explicitly', () => {
  const run = read('estate-oneclick/run.mts');
  for (const call of ['ensureRegistryAgent', 'estateTreasury']) {
    const at = run.indexOf(`await ${call}(`);
    assert.ok(at > 0, `run.mts no longer calls ${call}`);
    const args = run.slice(at, run.indexOf('});', at));
    assert.match(args, /paymasterService: paymasterServiceOf\(process\.env\)/, `run.mts ${call}: no paymasterService`);
  }
  // The estate's runtime takes the town's setting from the record, set or removed (retownVars).
  assert.match(run, /if \(own\.PAYMASTER_SERVICE\) setVar\('runtime', 'PAYMASTER_SERVICE', own\.PAYMASTER_SERVICE\);\s*else removeVar\('runtime', 'PAYMASTER_SERVICE'\);/);
  for (const f of ['estate-treasury.mts', 'estate-services.mts']) assert.match(read(f), /paymasterService: paymasterServiceOf\(process\.env\)/, f);
});
