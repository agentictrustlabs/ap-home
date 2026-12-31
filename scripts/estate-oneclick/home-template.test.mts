import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { getAddress } from 'viem';
import { WORKSPACES, fillIn, noWorkspaces, pairs, recount, refusal, rename, roundTrips, standInWorkspaces, standIns, streamsOf, templateInputs, type EstateFacts } from './home-template.mts';

const chain = 3436996;
const f: EstateFacts = { id: 'summit', homeHost: 'summit.example', brand: 'Summit Hearts', estateName: 'Summit Hearts',
  addresses: ['0x07796919f33102a4C2C7efFd3804d5DE19e60A05', '0x6cB3F22f904DC2E30267Ab9d127DB3E29b5B2c9F'] };
const stand = standIns(getAddress, 2);
const inputs = { NEXT_PUBLIC_HOME_ORIGIN: 'https://summit.example', NEXT_PUBLIC_A2A_DOMAIN: 'summit-runtime.acct.workers.dev', NEXT_PUBLIC_RPC_URL: 'https://summit-runtime.acct.workers.dev/rpc',
  NEXT_PUBLIC_BRAND_NAME: 'Summit Hearts', NEXT_PUBLIC_ESTATE_NAME: 'Summit Hearts', NEXT_PUBLIC_HOME_MCP_DELEGATE: f.addresses[0]!, NEXT_PUBLIC_HOME_MCP_ACT_DELEGATE: f.addresses[1]!,
  NEXT_PUBLIC_CHAIN_ID: String(chain), NEXT_PUBLIC_TOWN_AGENT_ORIGIN: 'https://town-agent.acct.workers.dev' };

test('the template\'s inputs carry no value of the estate, and filling them in gives the estate\'s inputs back', () => {
  const t = templateInputs(inputs, f, stand, chain);
  for (const v of Object.values(t)) assert.ok(!/summit|Summit|07796919|6cB3F22f/.test(v), v);
  assert.equal(t.NEXT_PUBLIC_TOWN_AGENT_ORIGIN, inputs.NEXT_PUBLIC_TOWN_AGENT_ORIGIN);
  assert.equal(t[WORKSPACES], standInWorkspaces(stand, chain));
  assert.equal(roundTrips(inputs, t, pairs(f, stand, chain), f, chain), null);
  // Two estates of one town are built from the same template.
  const other = { ...f, id: 'ridge', homeHost: 'ridge.example', brand: 'Ridge', estateName: 'Ridge' };
  const theirs = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.replaceAll('summit', 'ridge').replaceAll('Summit Hearts', 'Ridge')]));
  assert.deepEqual(templateInputs(theirs, other, stand, chain), t);
});

test('an estate whose id is part of a town value still comes back whole', () => {
  const g = { ...f, id: 'town' }; const theirs = { ...inputs, NEXT_PUBLIC_A2A_DOMAIN: 'town-runtime.acct.workers.dev', NEXT_PUBLIC_RPC_URL: 'https://town-runtime.acct.workers.dev/rpc' };
  assert.equal(roundTrips(theirs, templateInputs(theirs, g, stand, chain), pairs(g, stand, chain), g, chain), null);
});

test('a value of a shape the filling does not know is refused', () => {
  assert.equal(refusal(f), null);
  assert.match(refusal({ ...f, brand: 'Tom & Co' })!, /name/);
  assert.match(refusal({ ...f, brand: 'A "quoted" name' })!, /name/);
  assert.match(refusal({ ...f, homeHost: 'Bad Host' })!, /host/);
});

test('a counted text is counted again, in bytes, and one that does not change is left alone', () => {
  const text = `{"name":"${stand.brand}","url":"https://${stand.homeHost}","note":"café"}`;
  const stream = `1:"x"\n4:T${Buffer.byteLength(text).toString(16)},${text}5:["$","div",null,{}]\n6:T3,abc`;
  const fill = (s: string) => { for (const [a, b] of pairs(f, stand, chain)) s = s.split(a).join(b); return s; };
  const r = recount(stream, fill)!;
  assert.equal(r.length, 1);
  assert.equal(r[0]![0], `4:T${Buffer.byteLength(text).toString(16)},`);
  assert.equal(r[0]![1], `4:T${Buffer.byteLength(fill(text)).toString(16)},`);
  assert.equal(recount('4:Tzz,nope', fill), null);
  assert.equal(recount('4:Tffff,short', fill), null);
});

test('a page\'s cache entry gives its stream twice: bare, and in pieces inside the page', () => {
  const entry = JSON.stringify({ rsc: '1:"a"\n', html: '<html><script>self.__next_f.push([1,"1:\\"a\\"\\n"])</script><script>self.__next_f.push([1,"2:T3,"])</script><script>self.__next_f.push([1,"abc"])</script></html>' });
  assert.deepEqual(streamsOf(entry), ['1:"a"\n', '1:"a"\n2:T3,abc']);
});

test('filling in replaces every form, fixes the counts, renames what a browser keeps, and reports a stand-in left over', () => {
  const dir = mkdtempSync(join(tmpdir(), 'home-template-')); const t = join(dir, 't'), out = join(dir, 'o');
  mkdirSync(join(t, 'assets/_next/static/chunks'), { recursive: true }); mkdirSync(join(t, 'cache'), { recursive: true });
  const text = `About ${stand.brand} at https://${stand.homeHost}`;
  writeFileSync(join(t, 'cache/about.cache'), JSON.stringify({ rsc: `4:T${Buffer.byteLength(text).toString(16)},${text}` }));
  writeFileSync(join(t, 'assets/_next/static/chunks/1-aaaaaaaaaaaaaaaa.js'), `x('${standInWorkspaces(stand, chain)}');y("${stand.addresses[0]!.toLowerCase()}")`);
  writeFileSync(join(t, 'assets/_next/static/chunks/2-bbbbbbbbbbbbbbbb.js'), 'unchanged()');
  writeFileSync(join(t, 'assets/_next/static/chunks/webpack-cccccccccccccccc.js'), 'load("1-aaaaaaaaaaaaaaaa.js","2-bbbbbbbbbbbbbbbb.js")');
  writeFileSync(join(t, 'worker.js'), `page("webpack-cccccccccccccccc.js", "${stand.id}-runtime", "${stand.brand.toUpperCase()}")`);
  const mine = { ...f, workspaces: JSON.stringify({ estate: f.id, chain, home: 'https://' + f.homeHost, clients: [{ name: 'teams', delegate: f.addresses[0] }] }) };
  const r = fillIn(t, out, pairs(mine, stand, chain), stand);
  assert.deepEqual(r.left, []); assert.equal(r.recounted, 1);
  const filled = `About ${f.brand} at https://${f.homeHost}`;
  assert.equal(JSON.parse(readFileSync(join(out, 'cache/about.cache'), 'utf8')).rsc, `4:T${Buffer.byteLength(filled).toString(16)},${filled}`);
  const renamed = rename(t, out);
  assert.deepEqual(Object.keys(renamed).sort(), ['aaaaaaaaaaaaaaaa', 'cccccccccccccccc']);
  const chunks = readdirSync(join(out, 'assets/_next/static/chunks')).sort();
  assert.ok(chunks.includes('2-bbbbbbbbbbbbbbbb.js') && !chunks.some((c) => /aaaaaaaa|cccccccc/.test(c)));
  const one = readFileSync(join(out, 'assets/_next/static/chunks/1-' + renamed.aaaaaaaaaaaaaaaa + '.js'), 'utf8');
  assert.ok(one.includes(`x('${mine.workspaces}')`) && one.includes(f.addresses[0]!.toLowerCase()));
  assert.ok(readFileSync(join(out, 'assets/_next/static/chunks/webpack-' + renamed.cccccccccccccccc + '.js'), 'utf8').includes('1-' + renamed.aaaaaaaaaaaaaaaa + '.js'));
  const worker = readFileSync(join(out, 'worker.js'), 'utf8');
  assert.equal(worker, `page("webpack-${renamed.cccccccccccccccc}.js", "summit-runtime", "SUMMIT HEARTS")`);
  // A form nobody wrote a rule for is found and named, never passed over.
  writeFileSync(join(t, 'odd.js'), `z("${stand.brand.split('').reverse().join('')}", "${stand.id.slice(0, 6)}")`);
  assert.deepEqual(fillIn(t, join(dir, 'o2'), pairs(mine, stand, chain), stand).left.map((p) => p.split('/').at(-1)), ['odd.js']);
  assert.equal(noWorkspaces(f, chain), JSON.stringify({ estate: 'summit', chain, home: 'https://summit.example', clients: [] }));
});
