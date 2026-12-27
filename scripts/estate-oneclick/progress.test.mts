import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reporter } from './progress.mts';

test('a lost key-vault completion retries only the report with a fresh timestamp', async () => {
  const sent: {body: string, time: number}[] = [];
  const report = reporter({
    site: 'https://example.org', id: 'ap2-estate', secret: 'test', log: () => {},
    fetchImpl: async (_url, init) => {
      sent.push({ body: String(init?.body), time: Number(new Headers(init?.headers).get('x-build-timestamp')) });
      if (sent.length === 1) throw Error('disconnected');
      return Response.json({ ok: true });
    },
  });
  assert.equal(await report({ step: 'key-vault', state: 'done' }), true);
  assert.equal(sent.length, 2);
  assert.equal(sent[0]!.body, sent[1]!.body);
  assert.ok(sent[0]!.time < sent[1]!.time);
});

test('a missing running event and an explicit zero budget do not stall provisioning', async () => {
  let tries = 0;
  const report = reporter({
    site: 'https://example.org', id: 'ap2-estate', secret: 'test', log: () => {},
    fetchImpl: async () => { tries++; return new Response(null, {status: 503}); },
  });
  assert.equal(await report({ step: 'home', state: 'running' }), false);
  assert.equal(await report({ step: 'home', state: 'done' }, {retries: 0}), false);
  assert.equal(tries, 2);
});
