// Spec 471 step 2. Real signatures, the real ledger and the real gate. Each test is one way an app could reach records
// it was not allowed, or keep reaching them after it was stopped.
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { toHex, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { APP_ACCESS_SECONDS, APP_REQUESTS_PER_MINUTE, appAccessDigest, appRequestDigest, type AppRecordCommand, type AppVaultRequest } from '@ap-home/shared/app-access';
import { appCarry, appRecords } from '../src/app-access-routes.js';
import { privateAgentGateway } from '../src/private-agent-gateway.js';
import { fixture, settings } from './private-agent-storage-fixture.js';

const client_id = 'seed-bible-reader', folder = 'seed-bible';
const appKey = privateKeyToAccount(generatePrivateKey()), app = appKey.address.toLowerCase() as Hex;
const read = { op: 'read', name: 'highlights/JHN/3.jsonld' } as const;
const save = { op: 'save', name: read.name, revision: 0, text: '{"@graph":[]}' } as const;
const hash = () => toHex(crypto.getRandomValues(new Uint8Array(32)));

function station(t: { onTestFinished(f: () => void): void }, installed: string | undefined = JSON.stringify([{ client_id, name: 'Seed Reader', key: app, folder }])) {
  const db = new DatabaseSync(':memory:');
  t.onTestFinished(() => db.close());
  const f = fixture(db, undefined, undefined, installed), kept = new Map<string, { revision: number; text: string }>();
  const vaultApp = vi.fn(async ({ owner, command: c }: AppVaultRequest) => {
    if (c.op === 'list') return { op: c.op, records: [...kept].filter(([k]) => k.startsWith(owner)).map(([k, r]) => ({ name: k.slice(43), revision: r.revision })) };
    const at = owner + '/' + c.name, row = kept.get(at);
    if (c.op === 'read') return { op: c.op, record: row ? { name: c.name, ...row } : null };
    if ((row?.revision ?? 0) !== c.revision) return { refused: 'conflict' as const };
    kept.set(at, { revision: c.revision + 1, text: c.text });
    return { op: c.op, record: { name: c.name, revision: c.revision + 1 } };
  });
  f.vault.app = vaultApp;
  const at = { iss: settings.issuer, chainId: settings.chainId };
  const time = () => Math.floor(Date.now() / 1000) + f.state.offset;
  async function request(owner: Hex, ref: Hex, command: AppRecordCommand, over: Record<string, unknown> = {}, key = appKey) {
    const q = { ...at, owner, client_id, ref, at: time(), command, ...over } as Parameters<typeof appRequestDigest>[0];
    return f.gate.appRecord({ ...q, signature: await key.sign({ hash: appRequestDigest(q) }) });
  }
  async function visit(method: 'email' | 'google' = 'email') {
    const { input } = await f.person(f.actor, method), who = { agent: input.agent, session: input.session };
    const ask = (command: object) => f.gate.apps!({ ...at, command: { ...who, ...command } } as never);
    const prepare = async () => { const r = await ask({ op: 'prepare', client_id }); if (r?.op !== 'prepare') throw Error('no review'); return r; };
    const approve = async () => { const { grant } = await prepare(); const r = await ask({ op: 'approve', client_id, nonce: grant.nonce }); if (r?.op !== 'approve') throw Error('not approved'); return r; };
    return { ask, prepare, approve, input };
  }
  return { ...f, db, request, visit, kept, vaultApp, at };
}

it.each(['email', 'google'] as const)('a person with no deployed account (%s) approves once, and the app keeps and reads its own records', async (method) => {
  const cleanup: Array<() => void> = [];
  const f = station({ onTestFinished: x => cleanup.push(x) }), me = await f.visit(method);
  const { grant, digest, name } = await me.prepare();
  expect(name).toBe('Seed Reader');
  expect(grant).toMatchObject({ owner: f.actor, app, folder, client_id, method, operations: ['record.read', 'record.save'] });
  expect(grant.expires - grant.created).toBe(APP_ACCESS_SECONDS);
  expect(appAccessDigest(grant)).toBe(digest);
  const ok = await me.approve();
  expect(await f.request(f.actor, ok.ref, read)).toEqual({ op: 'read', record: null });
  expect(await f.request(f.actor, ok.ref, save)).toEqual({ op: 'save', record: { name: save.name, revision: 1 } });
  expect(await f.request(f.actor, ok.ref, read)).toEqual({ op: 'read', record: { name: read.name, revision: 1, text: save.text } });
  expect(await f.request(f.actor, ok.ref, { op: 'list' })).toEqual({ op: 'list', records: [{ name: read.name, revision: 1 }] });
  // A replayed save changes nothing.
  expect(await f.request(f.actor, ok.ref, save)).toEqual({ refused: 'conflict' });
  expect(await me.ask({ op: 'list' })).toEqual({ op: 'list', owner: f.actor, apps: [{ client_id, name: 'Seed Reader', expires: ok.expires }] });
  // The ledger keeps neither the person's address nor the signature.
  const row = JSON.stringify(f.db.prepare('SELECT * FROM private_agent_apps').all());
  expect(row).not.toContain(f.actor);
  // The Home session may end. The approval lasts until its own date.
  f.state.offset = 6 * 86400;
  expect(await f.request(f.actor, ok.ref, read)).toMatchObject({ op: 'read' });
  cleanup.forEach(x => x());
});

it('lets a person back into an app they already allowed, for the time they gave it, and not once they stop it', async t => {
  const f = station(t), me = await f.visit(), again = () => me.ask({ op: 'continue', client_id });
  expect(await again()).toBeNull(); // never allowed: ask
  const ok = await me.approve();
  expect(await again()).toEqual({ ...ok, op: 'continue' }); // the same permission, with the same end
  expect(await me.ask({ op: 'continue', client_id: 'other-app' })).toBeNull();
  // On the last day the person is asked again.
  const left = (seconds: number) => f.db.prepare('UPDATE private_agent_apps SET expires=?').run(Math.floor(Date.now() / 1000) + seconds);
  left(86400 + 30); expect(await again()).toMatchObject({ ref: ok.ref });
  left(86400 - 30); expect(await again()).toBeNull();
  left(APP_ACCESS_SECONDS);
  await me.ask({ op: 'withdraw', client_id });
  expect(await again()).toBeNull();
});

it('stops at once when the person says stop, even with the chain and the vault down', async t => {
  const f = station(t), me = await f.visit(), ok = await me.approve();
  const chain = vi.spyOn(f.service, 'state').mockRejectedValue(Error('down'));
  f.vaultApp.mockClear();
  expect(await me.ask({ op: 'withdraw', client_id })).toEqual({ op: 'withdraw' });
  expect(await f.request(f.actor, ok.ref, read)).toEqual({ refused: 'not_allowed' });
  expect(f.vaultApp).not.toHaveBeenCalled();
  chain.mockRestore();
  expect(await f.request(f.actor, ok.ref, read)).toEqual({ refused: 'not_allowed' });
  // A second approval does not revive the first.
  const again = await me.approve();
  expect(again.ref).not.toBe(ok.ref);
  expect(await f.request(f.actor, ok.ref, read)).toEqual({ refused: 'not_allowed' });
  expect(await f.request(f.actor, again.ref, read)).toMatchObject({ op: 'read' });
});

it('releases nothing when the withdrawal lands during the read, and an approval in flight cannot undo a withdrawal', async t => {
  const f = station(t), me = await f.visit(), ok = await me.approve();
  await f.request(f.actor, ok.ref, save);
  f.vaultApp.mockImplementationOnce(async () => { await me.ask({ op: 'withdraw', client_id }); return { op: 'read' as const, record: { name: read.name, revision: 1, text: 'private' } }; });
  expect(await f.request(f.actor, ok.ref, read)).toEqual({ refused: 'not_allowed' });
  const { grant } = await me.prepare();
  let once = true;
  const put = f.vault.put;
  f.vault.put = async (...a) => { if (once) { once = false; await me.ask({ op: 'withdraw', client_id }); } return put(...a); };
  expect(await me.ask({ op: 'approve', client_id, nonce: grant.nonce })).toBeNull();
  expect(await me.ask({ op: 'list' })).toMatchObject({ apps: [] });
});

it('refuses another key, person, app, permission, estate, chain, an old request, an expired one and a changed one', async t => {
  const f = station(t), me = await f.visit(), ok = await me.approve(), no = { refused: 'not_allowed' };
  const other = privateKeyToAccount(generatePrivateKey());
  f.vaultApp.mockClear();
  expect(await f.request(f.actor, ok.ref, read, {}, other)).toEqual(no);
  expect(await f.request(f.owner, ok.ref, read)).toEqual(no);
  expect(await f.request(f.actor, hash(), read)).toEqual(no);
  expect(await f.request(f.actor, ok.ref, read, { client_id: 'another-app' })).toEqual(no);
  expect(await f.request(f.actor, ok.ref, read, { iss: 'https://other.example' })).toEqual(no);
  expect(await f.request(f.actor, ok.ref, read, { chainId: 1 })).toEqual(no);
  expect(await f.request(f.actor, ok.ref, read, { at: Math.floor(Date.now() / 1000) - 61 })).toEqual(no);
  const q = { ...f.at, owner: f.actor, client_id, ref: ok.ref, at: Math.floor(Date.now() / 1000), command: read };
  const signature = await appKey.sign({ hash: appRequestDigest(q) });
  expect(await f.gate.appRecord({ ...q, command: { op: 'list' }, signature })).toEqual(no);
  f.state.offset = APP_ACCESS_SECONDS + 1;
  expect(await f.request(f.actor, ok.ref, read)).toEqual(no);
  expect(f.vaultApp).not.toHaveBeenCalled();
});

it('never leaves the folder', async t => {
  const f = station(t), me = await f.visit(), ok = await me.approve();
  for (const name of ['../profile', 'a/../../b', '/etc', 'a//b', '.hidden', 'a/', '', 'a'.repeat(201), 'a\nb', 'a%2fb'])
    await expect(f.request(f.actor, ok.ref, { op: 'read', name })).rejects.toThrow();
  // Signed by an app that skipped its own checks, the gate still refuses.
  const res = await appRecords(new Request('https://a2a.example/app-access/records', { method: 'POST', body: JSON.stringify({ ...f.at, owner: f.actor,
    client_id, ref: ok.ref, at: 1, command: { op: 'read', name: '../x' }, signature: '0x' + '1'.repeat(130) }) }), f.gate);
  expect(res.status).toBe(400);
  expect(f.vaultApp).not.toHaveBeenCalled();
});

it('ends when the account is deployed or the chain cannot answer, and never saves before the chain agrees', async t => {
  const f = station(t), me = await f.visit(), ok = await me.approve();
  f.vaultApp.mockClear();
  const chain = vi.spyOn(f.service, 'state').mockResolvedValue('unavailable' as never);
  expect(await f.request(f.actor, ok.ref, save)).toEqual({ refused: 'unavailable' });
  chain.mockRestore();
  f.state.deployed = true;
  expect(await f.request(f.actor, ok.ref, save)).toEqual({ refused: 'deployed' });
  expect(f.vaultApp).not.toHaveBeenCalled();
  expect(await f.request(f.actor, ok.ref, read)).toEqual({ refused: 'deployed' });
});

it('after deployment, hands the records only to the key the runtime verified, and only to read', async t => {
  const f = station(t), me = await f.visit(), ok = await me.approve();
  await f.request(f.actor, ok.ref, save);
  const q = { ...f.at, owner: f.actor, client_id, app, command: read };
  expect(await f.gate.appCarry(q)).toEqual({ refused: 'unavailable' }); // not deployed yet
  f.state.deployed = true;
  expect(await f.gate.appCarry(q)).toMatchObject({ op: 'read', record: { text: save.text } });
  expect(await f.gate.appCarry({ ...q, app: f.owner })).toEqual({ refused: 'not_allowed' });
  expect(await f.gate.appCarry({ ...q, command: save as never })).toEqual({ refused: 'unavailable' });
  expect(await f.gate.appCarry({ ...q, owner: '0x3333333333333333333333333333333333333333', command: { op: 'list' } })).toEqual({ op: 'list', records: [] });
  // The body can choose neither the person nor the key.
  const seen = vi.fn(async () => ({ op: 'list' as const, records: [] }));
  const env = { ESTATE_ID: 'ap1-estate', CHAIN_ID: String(settings.chainId), PERSON_ACCESS: { appCarry: seen } };
  const res = await appCarry(JSON.stringify({ client_id, owner: f.owner, app: f.owner, command: { op: 'list' } }), { owner: f.actor, app }, env);
  expect(res.status).toBe(200);
  expect(seen).toHaveBeenCalledWith(expect.objectContaining({ owner: f.actor, app }));
  // Every sign-in Home, whether or not it has a person-service issuer. Another estate's chain is not one.
  const at = (ESTATE_ID: string, CHAIN_ID: string) => appCarry(JSON.stringify({ client_id, command: { op: 'list' } }), { owner: f.actor, app }, { ...env, ESTATE_ID, CHAIN_ID });
  expect((await at('ap3-estate', '3436996')).status).toBe(200);
  expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({ iss: 'https://ap3.agenticprimitives.net', chainId: 3436996 }));
  expect((await at('ap3-estate', '3432073')).status).toBe(503);
});

it('needs the person’s own live session, a fresh review and a registered app', async t => {
  const f = station(t), me = await f.visit(), { grant } = await me.prepare();
  const approve = { op: 'approve', client_id, nonce: grant.nonce };
  expect(await me.ask({ ...approve, session: hash() })).toBeNull();
  expect(await me.ask({ ...approve, agent: f.owner })).toBeNull();
  expect(await me.ask({ ...approve, nonce: hash() })).toBeNull();
  expect(await me.ask({ ...approve, signature: '0x1234' })).toBeNull(); // spends the review
  expect(await me.ask(approve)).toBeNull();
  expect(await me.ask({ op: 'prepare', client_id: 'another-app' })).toBeNull();
  const off = station(t, ''), you = await off.visit();
  expect(await you.ask({ op: 'prepare', client_id })).toBeNull();
  expect(await off.request(off.actor, hash(), read)).toEqual({ refused: 'not_allowed' });
});

it('bounds the requests in a minute', async t => {
  const f = station(t), me = await f.visit(), ok = await me.approve();
  f.db.prepare('UPDATE private_agent_apps SET used=?, minute=?').run(APP_REQUESTS_PER_MINUTE, Math.floor(Date.now() / 60000));
  const now = Math.floor(Date.now() / 60000);
  const out = await f.request(f.actor, ok.ref, read);
  if (Math.floor(Date.now() / 60000) === now) expect(out).toEqual({ refused: 'busy' });
  f.state.offset = 60;
  expect(await f.request(f.actor, ok.ref, read)).toMatchObject({ op: 'read' });
});

it('refuses a browser at the app’s door and passes the person’s commands through the gateway', async t => {
  const f = station(t);
  for (const h of ['cookie', 'origin', 'authorization'])
    expect((await appRecords(new Request('https://a2a.example/app-access/records', { method: 'POST', headers: { [h]: 'x' }, body: '{}' }), f.gate)).status).toBe(403);
  const token = 't'.repeat(40), digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex');
  const apps = vi.fn(async () => ({ op: 'withdraw' as const }));
  const res = await privateAgentGateway({ ...f.gate, apps }, digest)(new Request('https://g.example/v1/private-agent/apps', { method: 'POST',
    headers: { authorization: 'Bearer ' + token }, body: '{"a":1}' }));
  expect(await res.json()).toEqual({ answer: { op: 'withdraw' } });
});
