// Inspect only public metadata at the registered Faithnet PAP client and company door.
import assert from 'node:assert/strict';
const clientId = 'https://pap.faithnet.io/client.json';
const door = 'https://ligonier-door.ap-federation.faithnet.io';
async function get(url: string) {
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  assert.equal(r.status, 200);
  return r.json();
}
const client = await get(clientId);
const company = await get(door + '/.well-known/poppy.json');
assert.equal(client.client_id, clientId);
assert.equal(company.auth.issuer, door);
assert.ok(company.auth.device.scopes.includes('poppy:read'));
const feed = await get(door + '/federation/receipts');
assert.equal(feed.boundaryId, 'pap-door:' + new URL(door).hostname);
assert.ok(Array.isArray(feed.recent) && feed.recent.length > 0);
const counts: Record<string, number> = {};
for (const row of feed.recent) {
  assert.deepEqual(Object.keys(row).sort(), ['at','effect','kind','subjectDigest']);
  assert.ok(Number.isFinite(Date.parse(row.at)));
  assert.match(row.kind, /^door\.[a-z-]+$/);
  assert.ok(['ADMIT','DENY'].includes(row.effect));
  if (row.subjectDigest !== null) assert.match(row.subjectDigest, /^[a-f0-9]{32}$/);
  const event = row.kind + ':' + row.effect;
  counts[event] = (counts[event] ?? 0) + 1;
}
assert.deepEqual(counts, feed.counts);
assert.ok(counts['door.sign-in:ADMIT'] > 0);
console.log(JSON.stringify({ checkedAt: new Date().toISOString(), clientId, companyIssuer: door, window: feed.window, receipts: feed.recent.length,
  fields: ['at','effect','kind','subjectDigest'], counts }, null, 2));
