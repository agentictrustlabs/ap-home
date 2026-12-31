import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sendSync } from './send-sync.mts';

const post = (method: string, params: unknown[], id = 1) => ({ method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
const reply = (o: unknown) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
const methodOf = (init?: RequestInit) => JSON.parse(String(init?.body)).method as string;

test('a send goes out as the waiting kind; the caller gets the hash, and its receipt without another request', async () => {
  const seen: string[] = [];
  const f = sendSync((async (_u, init) => { seen.push(methodOf(init)); return reply({ jsonrpc: '2.0', id: 9, result: { transactionHash: '0xAbC', status: '0x1' } }); }) as typeof fetch);
  assert.deepEqual(await (await f('https://rpc.example', post('eth_sendRawTransaction', ['0xf8'], 9))).json(), { jsonrpc: '2.0', id: 9, result: '0xAbC' });
  assert.deepEqual(await (await f('https://rpc.example', post('eth_getTransactionReceipt', ['0xabc'], 10))).json(), { jsonrpc: '2.0', id: 10, result: { transactionHash: '0xAbC', status: '0x1' } });
  assert.deepEqual(seen, ['eth_sendRawTransactionSync']);
});

test('a gateway without the method gets the plain send, and is not asked again', async () => {
  const seen: string[] = [];
  const f = sendSync((async (_u, init) => { const m = methodOf(init); seen.push(m); return m === 'eth_sendRawTransactionSync' ? reply({ id: 1, error: { code: -32601, message: 'method not permitted' } }) : reply({ id: 1, result: m === 'eth_sendRawTransaction' ? '0x01' : null }); }) as typeof fetch);
  assert.equal((await (await f('https://rpc.example', post('eth_sendRawTransaction', ['0xf8']))).json()).result, '0x01');
  await f('https://rpc.example', post('eth_sendRawTransaction', ['0xf9']));
  await f('https://rpc.example', post('eth_getTransactionReceipt', ['0x01']));
  assert.deepEqual(seen, ['eth_sendRawTransactionSync', 'eth_sendRawTransaction', 'eth_sendRawTransaction', 'eth_getTransactionReceipt']);
});

test('a wait that ran out still gives the hash; the chain\'s own refusal is handed back; other calls pass untouched', async () => {
  const timeout = sendSync((async () => reply({ id: 1, error: { code: 4, message: 'not in a block yet', data: '0x77' } })) as typeof fetch);
  assert.equal((await (await timeout('https://rpc.example', post('eth_sendRawTransaction', ['0xf8']))).json()).result, '0x77');
  const refused = sendSync((async () => reply({ id: 1, error: { code: -32000, message: 'Nonce too low' } })) as typeof fetch);
  assert.equal((await (await refused('https://rpc.example', post('eth_sendRawTransaction', ['0xf8']))).json()).error.message, 'Nonce too low');
  const seen: unknown[] = [];
  const plain = sendSync((async (_u, init) => { seen.push(init?.body); return reply({}); }) as typeof fetch);
  await plain('https://rpc.example', post('eth_call', [{}]));
  await plain('https://rpc.example', { method: 'POST', body: JSON.stringify([{ method: 'eth_sendRawTransaction', params: ['0x'] }]) });
  await plain('https://other.example/api', { method: 'POST', body: '{"hello":1}' });
  assert.equal(seen.length, 3);
  assert.ok(!seen.some((b) => String(b).includes('Sync')));
});
