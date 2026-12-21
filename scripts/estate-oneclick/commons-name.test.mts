import test from 'node:test';
import assert from 'node:assert/strict';
import { claimCommonsEstateName, commonsRoot, exactDomainCheck } from './commons-name.mts';

const wellKnown = (naming: unknown) => (async () => new Response(JSON.stringify({ naming }))) as unknown as typeof fetch;

test('the .estate root is read from the federation\'s own published file, and a missing one stops the build', async () => {
  const r = await commonsRoot(wellKnown({ chainId: 3431798, gateway: 'https://commons.example', registry: '0x17e2e43255A0b38C8AcE2b0411B248959C2240eB', roots: { estate: { node: `0x${'30'.repeat(32)}`, subregistry: '0x93F71Ba834CB13d96e1Ae417fd3FDd51612fb6cD' } } }));
  assert.equal(r.estate.subregistry, '0x93F71Ba834CB13d96e1Ae417fd3FDd51612fb6cD');
  await assert.rejects(commonsRoot(wellKnown({ chainId: 3431798, gateway: 'https://commons.example', registry: '0x17e2e43255A0b38C8AcE2b0411B248959C2240eB', roots: {} })), /\.estate root/);
  await assert.rejects(claimCommonsEstateName({ label: 'x', agent: '0x0000000000000000000000000000000000000001', fetchFn: wellKnown({}) }), /\.estate root/);
});

test('DNS: a name need not exist; a registered one needs its holder\'s _ens TXT naming the owner; no answer is no guess', async () => {
  const dns = (answers: Record<string, unknown[]>) => (async (u: string) => {
    const q = new URL(u).searchParams; return new Response(JSON.stringify({ Status: 0, Answer: answers[`${q.get('name')}/${q.get('type')}`] ?? [] }));
  }) as unknown as typeof fetch;
  assert.deepEqual(await exactDomainCheck('free.estate', '0xAb', dns({})), { registered: false, proven: false, unknown: false });
  assert.deepEqual(await exactDomainCheck('held.estate', '0xAb', dns({ 'held.estate/NS': [{}] })), { registered: true, proven: false, unknown: false });
  assert.equal((await exactDomainCheck('held.estate', '0xAb', dns({ 'held.estate/A': [{}], '_ens.held.estate/TXT': [{ type: 16, data: '"a=0xab"' }] }))).proven, true);
  assert.equal((await exactDomainCheck('x.estate', '0xAb', (async () => new Response('', { status: 500 })) as unknown as typeof fetch)).unknown, true);
});
