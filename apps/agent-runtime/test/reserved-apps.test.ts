// Spec 471 step 2 and Ring 0 spec 472. A person allows an app at their Home's sign-in; the app then asks their agent at
// the ordinary door. Real signatures, the real ledger, the real gate and the real Library code. The vault's own checks
// are tested with the vault (apps/vault/test/private-agent-storage.test.ts).
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { keccak256, toBytes, toHex, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { APP_ACCESS_SECONDS, APP_ASK_SCHEME, appAccessDigest, appAskDigest, type AppLibraryReply, type AppLibraryRequest } from '@ap-home/shared/app-access';
import { appLibraryAsk } from '../src/app-library.js';
import { privateAgentGateway } from '../src/private-agent-gateway.js';
import { fixture, settings } from './private-agent-storage-fixture.js';

const client_id = 'seed-bible-reader', folder = 'seed-bible';
const appKey = privateKeyToAccount(generatePrivateKey()), app = appKey.address.toLowerCase() as Hex;
const hash = () => toHex(crypto.getRandomValues(new Uint8Array(32)));

function station(t: { onTestFinished(f: () => void): void }, installed: string | undefined = JSON.stringify([{ client_id, name: 'Seed Reader', key: app, folder }])) {
  const db = new DatabaseSync(':memory:');
  t.onTestFinished(() => db.close());
  const f = fixture(db, undefined, undefined, installed);
  const at = { iss: settings.issuer, chainId: settings.chainId };
  async function visit(method: 'email' | 'google' = 'email') {
    const { input } = await f.person(f.actor, method), who = { agent: input.agent, session: input.session };
    const ask = (command: object) => f.gate.apps!({ ...at, command: { ...who, ...command } } as never);
    const prepare = async () => { const r = await ask({ op: 'prepare', client_id }); if (r?.op !== 'prepare') throw Error('no review'); return r; };
    const approve = async () => { const { grant } = await prepare(); const r = await ask({ op: 'approve', client_id, nonce: grant.nonce }); if (r?.op !== 'approve') throw Error('not approved'); return r; };
    return { ask, prepare, approve, input };
  }
  return { ...f, db, visit, at };
}

it.each(['email', 'google'] as const)('a person with no deployed account (%s) approves once, and the permission is a record in their vault', async (method) => {
  const cleanup: Array<() => void> = [];
  const f = station({ onTestFinished: x => cleanup.push(x) }), me = await f.visit(method);
  const { grant, digest, name } = await me.prepare();
  expect(name).toBe('Seed Reader');
  expect(grant).toMatchObject({ owner: f.actor, app, folder, client_id, method, operations: ['record.read', 'record.save'] });
  expect(grant.expires - grant.created).toBe(APP_ACCESS_SECONDS);
  expect(appAccessDigest(grant)).toBe(digest);
  const ok = await me.approve();
  expect([...f.permitted.values()]).toEqual([{ client_id, ref: ok.ref, app, enrollment: grant.enrollment, expires: ok.expires }]);
  expect(await me.ask({ op: 'list' })).toEqual({ op: 'list', owner: f.actor, apps: [{ client_id, name: 'Seed Reader', expires: ok.expires }] });
  // The gate keeps no list of its own: the vault's is the only one.
  expect(f.db.prepare("SELECT name FROM sqlite_master WHERE name='private_agent_apps'").all()).toEqual([]);
  cleanup.forEach(x => x());
});

it('lets a person back into an app they already allowed, for the time they gave it, and not once they stop it', async t => {
  const f = station(t), me = await f.visit(), again = () => me.ask({ op: 'continue', client_id });
  expect(await again()).toBeNull(); // never allowed: ask
  const ok = await me.approve();
  expect(await again()).toEqual({ ...ok, op: 'continue' }); // the same permission, with the same end
  expect(await me.ask({ op: 'continue', client_id: 'other-app' })).toBeNull();
  // On the last day the person is asked again.
  const left = (seconds: number) => { for (const r of f.permitted.values()) r.expires = Math.floor(Date.now() / 1000) + seconds; };
  left(86400 + 30); expect(await again()).toMatchObject({ ref: ok.ref });
  left(86400 - 30); expect(await again()).toBeNull();
  left(APP_ACCESS_SECONDS);
  expect(await me.ask({ op: 'withdraw', client_id })).toEqual({ op: 'withdraw' });
  expect(await again()).toBeNull();
  expect(f.permitted.size).toBe(0);
  f.state.deployed = true;
  await me.approve().catch(() => undefined);
  expect(await again()).toBeNull(); // a deployed account's permission is the ordinary one
});

it('stops with the chain down, never says stopped on a guess, and an approval in flight cannot undo a stop', async t => {
  const f = station(t), me = await f.visit();
  await me.approve();
  const chain = vi.spyOn(f.service, 'state').mockRejectedValue(Error('down'));
  expect(await me.ask({ op: 'withdraw', client_id })).toEqual({ op: 'withdraw' });
  expect(f.permitted.size).toBe(0);
  chain.mockRestore();
  // The vault cannot be reached: the person is not told it stopped, and they are not told "none" either.
  await me.approve();
  f.state.vaultDown = true;
  expect(await me.ask({ op: 'withdraw', client_id })).toBeNull();
  expect(await me.ask({ op: 'list' })).toBeNull();
  f.state.vaultDown = false;
  expect(await me.ask({ op: 'withdraw', client_id })).toEqual({ op: 'withdraw' });
  // Stopped while the approval was being sealed.
  const { grant } = await me.prepare();
  let once = true;
  const put = f.vault.put;
  f.vault.put = async (...a) => { if (once) { once = false; await me.ask({ op: 'withdraw', client_id }); } return put(...a); };
  expect(await me.ask({ op: 'approve', client_id, nonce: grant.nonce })).toBeNull();
  expect(await me.ask({ op: 'list' })).toMatchObject({ apps: [] });
  expect(f.permitted.size).toBe(0);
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
  expect(f.permitted.size + off.permitted.size).toBe(0);
});

it('passes the person’s commands through the gateway, and the gate answers no app', async t => {
  const f = station(t);
  const token = 't'.repeat(40), digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex');
  const apps = vi.fn(async () => ({ op: 'withdraw' as const }));
  const res = await privateAgentGateway({ ...f.gate, apps }, digest)(new Request('https://g.example/v1/private-agent/apps', { method: 'POST',
    headers: { authorization: 'Bearer ' + token }, body: '{"a":1}' }));
  expect(await res.json()).toEqual({ answer: { op: 'withdraw' } });
  expect(Object.keys(f.gate).filter(k => /record|carry/i.test(k))).toEqual([]);
});

// ── the door ────────────────────────────────────────────────────────────────────────────────────────────────────────
const person = '0x2222222222222222222222222222222222222222' as Hex, ref = hash();
const env = (vault: object | undefined, steps = ['library.file.read@seed-bible', 'library.files.list@seed-bible', 'library.file.save@seed-bible', 'person.friend.list']) => ({
  ESTATE_ID: 'ap1-estate', CHAIN_ID: String(settings.chainId), APP_VAULT: vault as never, APP_STEPS: JSON.stringify({ [app]: steps }) });
/** The vault's contract, kept in memory: one folder's index entries and documents. */
function folderVault() {
  const state = { base: -1, entries: [] as Array<Record<string, unknown>>, docs: new Map<string, Record<string, unknown>>(), refuse: null as null | string, calls: [] as AppLibraryRequest[] };
  const library = vi.fn(async (q: AppLibraryRequest): Promise<AppLibraryReply> => {
    state.calls.push(q);
    if (state.refuse) return { refused: state.refuse as never };
    const c = q.command;
    if (c.op === 'read') return { op: 'read', base: state.base, entries: structuredClone(state.entries), documents: Object.fromEntries(c.ids.flatMap(i => state.docs.has(i) ? [[i, state.docs.get(i)!]] : [])) };
    if (c.base !== state.base) return { refused: 'conflict' };
    state.base++;
    state.entries = [...state.entries.filter(e => e.id !== c.entry.id), c.entry];
    state.docs.set(String(c.document.id), c.document);
    return { op: 'save' };
  });
  return { library, state };
}
const spent = new Set<string>();
const once = async (_owner: string, digest: string) => !spent.has(digest) && !!spent.add(digest);
async function knock(vault: object | undefined, step: { toolId: string; args: Record<string, unknown> } | null, over: { body?: object; terms?: object; key?: typeof appKey; headers?: Record<string, string>; raw?: string; steps?: string[] } = {}) {
  const raw = over.raw ?? JSON.stringify({ method: 'harness.ask', nonce: hash(), addressee: person, message: 'keep my highlight', ...(step && { plan: { steps: [step] } }), rowsOnly: true, ...over.body });
  const terms = { iss: settings.issuer, chainId: settings.chainId, owner: person, client_id, ref, at: Math.floor(Date.now() / 1000), bodyHash: keccak256(toBytes(raw)), ...over.terms };
  const token = Buffer.from(JSON.stringify({ ...terms, signature: await (over.key ?? appKey).sign({ hash: appAskDigest(terms as never) }) })).toString('base64url');
  const res = await appLibraryAsk(new Headers({ authorization: `${APP_ASK_SCHEME} ${token}`, ...over.headers }), raw, env(vault, over.steps), once);
  return { status: res!.status, out: await res!.json() as { ok: boolean; error?: string; reply?: { results: Array<{ toolId: string; result: Record<string, unknown> }> } } };
}
const save = (text: string, name = '3.jsonld', more: object = {}) => ({ toolId: 'library.file.save', args: { folder: 'seed-bible/highlights/JHN', name, text, kind: 'json-ld', contentType: 'application/ld+json', ...more } });
const read = (name = '3.jsonld', more: object = {}) => ({ toolId: 'library.file.read', args: { folder: 'seed-bible/highlights/JHN', name, ...more } });
const result = (r: Awaited<ReturnType<typeof knock>>) => r.out.reply?.results[0]?.result;

it('answers the ordinary Library steps at the ordinary door, in the ordinary form, for a person whose account is not deployed', async () => {
  const v = folderVault();
  expect(await appLibraryAsk(new Headers({ authorization: 'A2A-Session abc' }), '{}', env(v), once)).toBeNull(); // not this scheme: the ordinary checks go on
  const first = await knock(v, save('{"@graph":[1]}'));
  expect(first.status).toBe(200);
  expect(result(first)).toMatchObject({ saved: true, owner: person, file: { name: '3.jsonld', folder: 'seed-bible/highlights/JHN', version: 1 } });
  // The same two records every Library document is: an index entry with no body, and the document.
  const [entry] = v.state.entries, id = String(entry!.id);
  expect(entry).toMatchObject({ name: '3.jsonld', folder: 'seed-bible/highlights/JHN', kind: 'json-ld', version: 1 });
  expect(entry).not.toHaveProperty('bytesB64');
  expect(v.state.docs.get(id)).toMatchObject({ id, version: 1, commitment: entry!.contentCommitment, bytesB64: Buffer.from('{"@graph":[1]}').toString('base64') });
  expect(result(await knock(v, read()))).toMatchObject({ read: true, text: '{"@graph":[1]}', file: { id, version: 1 } });
  expect(result(await knock(v, read('3.jsonld', { id })))).toMatchObject({ read: true, text: '{"@graph":[1]}' });
  // Saved again: the same document, its next version. An id in the ask is dropped; the path decides the document.
  expect(result(await knock(v, save('{"@graph":[1,2]}', '3.jsonld', { id: 'art-someone-elses' })))).toMatchObject({ saved: true, file: { id, version: 2 } });
  expect(v.state.entries).toHaveLength(1);
  expect(result(await knock(v, { toolId: 'library.files.list', args: { folder: 'seed-bible', max: 100 } }))).toMatchObject({ count: 1, files: [{ id, version: 2 }] });
  expect(result(await knock(v, read('4.jsonld')))).toMatchObject({ read: false, refused: expect.stringContaining('no document named') });
  // Every call carried the app's own signed ask to the vault, which checks it again.
  expect(v.state.calls.every(c => c.ask.owner === person && c.ask.ref === ref && c.ask.client_id === client_id)).toBe(true);
});

it('puts a save on top of another device’s, and says so when it cannot', async () => {
  const v = folderVault();
  await knock(v, save('one'));
  const real = v.library.getMockImplementation()!;
  let raced = false;
  v.library.mockImplementation(async q => {
    if (q.command.op === 'save' && !raced) { raced = true; v.state.base++; return { refused: 'conflict' }; }
    return real(q);
  });
  expect(result(await knock(v, save('two', '5.jsonld')))).toMatchObject({ saved: true });
  expect(v.state.entries.map(e => e.name).sort()).toEqual(['3.jsonld', '5.jsonld']);
  v.library.mockImplementation(async q => q.command.op === 'save' ? { refused: 'conflict' } : real(q));
  expect(await knock(v, save('three', '6.jsonld'))).toMatchObject({ status: 409, out: { ok: false, error: 'conflict' } });
});

it('refuses every other step, folder, person, key, body and replay before the vault is asked', async () => {
  const v = folderVault(), no = (status: number, error: string) => ({ status, out: { ok: false, error } });
  const tool = (toolId: string, args: object = {}) => knock(v, { toolId, args: { ...args } });
  for (const r of [
    await tool('person.friend.list'), // registered for the app, but not open before deployment
    await tool('library.file.publish', { folder: 'seed-bible', name: 'a' }),
    await tool('library.grant.issue', { folder: 'seed-bible' }),
    await tool('vault.record.get', { recordType: 'impact-profile' }),
    await knock(v, save('x', 'a', { folder: 'journal' })),
    await knock(v, save('x', 'a', { folder: 'seed-bible/../journal' })),
    await knock(v, save('x', 'a', { accessPolicy: 'public' })),
    await knock(v, read('a', { folder: 'seed-bible-other' })),
    await knock(v, null), // a question: no model answers for an undeployed account
    await knock(v, save('x'), { body: { addressee: '0x1111111111111111111111111111111111111111' } }),
    await knock(v, save('x'), { body: { session: 'x' } }),
    await knock(v, save('x'), { body: { plan: { steps: [save('x'), save('y')] } } }),
    await knock(v, save('x'), { key: privateKeyToAccount(generatePrivateKey()) }),
    await knock(v, save('x'), { steps: ['library.file.read@seed-bible'] }),
  ]) expect(r).toEqual(no(403, 'not_available_before_deployment'));
  for (const r of [
    await knock(v, save('x'), { terms: { bodyHash: hash() } }),
    await knock(v, save('x'), { terms: { iss: 'https://other.example' } }),
    await knock(v, save('x'), { terms: { chainId: 1 } }),
    await knock(v, save('x'), { terms: { at: Math.floor(Date.now() / 1000) - 61 } }),
    await knock(v, save('x'), { headers: { cookie: 'a=b' } }),
    await knock(v, save('x'), { headers: { origin: 'https://evil.example' } }),
  ]) expect(r).toEqual(no(403, 'not_allowed'));
  // The same signed ask, sent twice.
  const raw = JSON.stringify({ method: 'harness.ask', nonce: 'n', addressee: person, message: 'm', plan: { steps: [read()] } });
  const at = Math.floor(Date.now() / 1000);
  expect((await knock(v, null, { raw, terms: { at } })).status).toBe(200);
  expect(await knock(v, null, { raw, terms: { at } })).toEqual(no(403, 'not_allowed'));
  expect(v.library).toHaveBeenCalledTimes(1);
  expect(v.state.entries).toEqual([]);
  expect(await knock(undefined, read())).toEqual(no(503, 'unavailable'));
});

it('says what the vault said: stopped, deployed, full, busy or down. Never an empty Library', async () => {
  const v = folderVault();
  for (const [why, status] of [['not_allowed', 403], ['deployed', 409], ['full', 409], ['busy', 429], ['unavailable', 503]] as const) {
    v.state.refuse = why;
    expect(await knock(v, read())).toEqual({ status, out: { ok: false, error: why } });
    expect(await knock(v, save('x'))).toEqual({ status, out: { ok: false, error: why } });
    expect(await knock(v, { toolId: 'library.files.list', args: { folder: 'seed-bible' } })).toEqual({ status, out: { ok: false, error: why } });
  }
  v.library.mockRejectedValue(Error('down'));
  expect(await knock(v, read())).toEqual({ status: 503, out: { ok: false, error: 'unavailable' } });
});
