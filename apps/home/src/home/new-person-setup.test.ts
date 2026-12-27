// Ring 0 spec 466 L7: for a NEW person the estate's part of her credentials begins when her agent exists, beside her
// vault's setup, and the request that keeps them waits for the vault key and the grant only. The real onboarding and
// the real request client run here; the network, the chain read and the playbook are stand-ins.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const AGENT = '0x' + 'a1'.repeat(20), SERVICE = '0x' + 'b2'.repeat(20), KEY = '0x' + 'c3'.repeat(20);
const playbook = vi.hoisted(() => ({ assign: (async () => ({ ok: true })) as () => Promise<{ ok: boolean }>, calls: 0 }));
vi.mock('../csrf', () => ({ ensureCsrfToken: async () => 't', csrfHeaders: () => ({}), resetCsrf: () => {}, invalidateCsrfCache: () => {} }));
vi.mock('../lib/inbox-delivery', () => ({ INTERACTIONS_SERVICE_SA: '0x' + 'b2'.repeat(20), DELIVERY_SERVICE_SA: undefined, MCP_SERVER_ID: 'urn:mcp:server:test' }));
vi.mock('./default-archetype', () => ({ currentDefaultArchetype: async () => null, assignDefaultArchetype: () => { playbook.calls++; return playbook.assign(); } }));
vi.mock('../connect-client', async (original) => ({ ...await original<object>(), isAgentDeployed: async () => true }));

const { secureHomeNoName, personPlanesInPlace, personPlanesComing } = await import('./onboarding');
const { ensurePlaybook } = await import('./ensure-playbook');
const { finishEstateCredentials, forgetEstateCredentials, beginEstateCredentials, requestEstateCredentials } = await import('./estate-credentials-client');

const view = { held: true, standing: 'valid' };
const ready = { status: 200, body: { enabled: true, emailOffered: true, results: { member: view, email: view } } };
type Answer = { status?: number; body: unknown };
/** What happened, in order: `>path` when a request was made, `<path` when it was answered. */
let log: string[];
let sent: ((name: string, body: unknown) => void) | undefined;
let answers: Record<string, () => Answer | Promise<Answer>>;
const held = () => { let open!: () => void; const gate = new Promise<void>((r) => { open = r; }); return { gate, open }; };
const estate = () => log.filter((l) => l.startsWith('>estate'));

beforeEach(() => {
  log = []; sent = undefined; playbook.calls = 0; playbook.assign = async () => ({ ok: true });
  forgetEstateCredentials();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  answers = {
    bootstrap: () => ({ body: { ok: true, agent: AGENT } }),
    sign: () => ({ body: { ok: true, signature: '0x' + '11'.repeat(65) } }),
    'is-bound': () => ({ body: { bound: false } }),
    'server-info': () => ({ body: { serverId: 'urn:mcp:server:test', serverKey: KEY } }),
    provision: () => ({ body: { ok: true, kmsKeyRef: 'kek' } }),
    bind: () => ({ body: { ok: true } }),
    status: () => ({ body: {} }),
    'interactions-session-key': () => ({ body: { ok: true, address: SERVICE } }),
    grant: () => ({ body: { ok: true } }),
    'estate:begin': () => ({ status: 409, body: { error: 'credential_vault_grant_required' } }),
    'estate:connect': () => ready,
  };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const last = url.split('?')[0]!.split('/').at(-1)!;
    const name = last === 'estate-credentials' ? 'estate:' + ((JSON.parse(String(init?.body)) as { begin?: true }).begin ? 'begin' : 'connect') : last;
    log.push('>' + name);
    if (init?.body) sent?.(name, JSON.parse(String(init.body)));
    const a = await (answers[name] ?? (() => { throw Error('unexpected request ' + url); }))();
    log.push('<' + name);
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200 });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });
const settled = () => new Promise((r) => setTimeout(r, 20));

describe('a new person’s setup (spec 466 L7)', () => {
  it('begins once, right after the agent exists and before any of the setup has ended; the last request follows key and grant', async () => {
    const begin = held();
    answers['estate:begin'] = async () => { await begin.gate; return { status: 409, body: { error: 'credential_vault_grant_required' } }; };
    expect((await secureHomeNoName({ token: 'new-a' }, { claimPendingNameVia: 'email' })).ok).toBe(true);
    await settled();
    expect(log.indexOf('>estate:begin')).toBeGreaterThan(log.indexOf('<bootstrap'));
    expect(log.indexOf('>estate:begin')).toBeLessThan(log.indexOf('<server-info'));
    expect(log).not.toContain('>is-bound');                // an agent just made has no binding to look for
    // The first request is still open: the last one did not wait for it, only for the key and the grant.
    expect(log).not.toContain('<estate:begin');
    expect(log.indexOf('>estate:connect')).toBeGreaterThan(Math.max(log.indexOf('<bind'), log.indexOf('<grant')));
    expect(personPlanesInPlace('new-a')).toBe(true);
    begin.open();
    await settled();
    expect(estate()).toEqual(['>estate:begin', '>estate:connect']);
  });
  it('is not asked again by the session that opens next', async () => {
    await secureHomeNoName({ token: 'new-b' }, { claimPendingNameVia: 'email' });
    expect(await finishEstateCredentials('new-b')).toMatchObject({ kind: 'ready' });
    void beginEstateCredentials('new-b');
    await finishEstateCredentials('new-b');
    expect(estate()).toEqual(['>estate:begin', '>estate:connect']);
  });
  it('puts the vault key and the grant in place together, not one after the other', async () => {
    const bind = held();
    answers.bind = async () => { await bind.gate; return { body: { ok: true } }; };
    const done = secureHomeNoName({ token: 'new-c' }, { claimPendingNameVia: 'email' });
    await vi.waitFor(() => expect(log).toContain('<grant'));
    expect(log).not.toContain('<bind');
    expect(log).not.toContain('>estate:connect');       // the grant alone is not enough to keep a credential
    bind.open();
    await done;
    await vi.waitFor(() => expect(log).toContain('>estate:connect'));
  });
  it('keeps the credentials, and opens the session, while the playbook is still being written; it is written once', async () => {
    const slow = held();
    playbook.assign = async () => { await slow.gate; return { ok: true }; };
    expect((await secureHomeNoName({ token: 'new-d' }, { claimPendingNameVia: 'email', playbookLater: true })).ok).toBe(true);
    await vi.waitFor(() => expect(log).toContain('<estate:connect'));
    expect(playbook.calls).toBe(1);
    const session = ensurePlaybook(AGENT, 'new-d');       // the session's own check waits for it
    slow.open();
    await session;
    expect(playbook.calls).toBe(1);
    expect(log).not.toContain('>channels');
  });
  it('a caller that leaves the page still waits for the playbook, and the credentials do not', async () => {
    const slow = held();
    playbook.assign = async () => { await slow.gate; return { ok: true }; };
    let finished = false;
    const done = secureHomeNoName({ token: 'new-e' }).then(() => { finished = true; });
    await vi.waitFor(() => expect(log).toContain('<estate:connect'));
    expect(finished).toBe(false);
    slow.open();
    await done;
  });
  it('a first request that fails says nothing, blocks nothing, and is not what the page reads', async () => {
    answers['estate:begin'] = () => { throw Error('offline'); };
    const answer = held();
    answers['estate:connect'] = async () => { await answer.gate; return ready; };
    expect((await secureHomeNoName({ token: 'new-f' }, { claimPendingNameVia: 'email' })).ok).toBe(true);
    const page = requestEstateCredentials('new-f', 'connect', 5_000);   // the page shares the request in flight
    answer.open();
    expect(await page).toMatchObject({ kind: 'ready' });
    expect(estate()).toEqual(['>estate:begin', '>estate:connect']);
  });
  it('asks nothing here when a plane could not be put in place: the session repairs it and then asks', async () => {
    answers.bind = () => ({ status: 503, body: { error: 'vault' } });
    expect((await secureHomeNoName({ token: 'new-g' }, { claimPendingNameVia: 'email' })).ok).toBe(true);
    await settled();
    expect(estate()).toEqual(['>estate:begin']);
    expect(personPlanesInPlace('new-g')).toBe(false);
    expect(await finishEstateCredentials('new-g')).toMatchObject({ kind: 'ready' });
  });
  it('opens the Home when the agent exists: key, grant, credentials and playbook land after it, each once and in order', async () => {
    const provision = held();
    answers.provision = async () => { await provision.gate; return { body: { ok: true, kmsKeyRef: 'kek' } }; };
    expect((await secureHomeNoName({ token: 'new-h' }, { claimPendingNameVia: 'email', playbookLater: true, planesLater: true })).ok).toBe(true);
    const coming = personPlanesComing('new-h');
    expect(coming).not.toBeNull();                         // the session waits for this one, and makes none of its own
    expect(personPlanesComing('another-session')).toBeNull();
    expect(personPlanesInPlace('new-h')).toBe(false);
    await settled();
    expect(log).not.toContain('>bind');
    expect(estate()).toEqual(['>estate:begin']);           // nothing that is kept in the vault is asked before it is ready
    expect(playbook.calls).toBe(0);
    provision.open();
    expect(await coming).toBe(true);
    await settled();
    expect(log.filter((l) => l === '>bind' || l === '>grant' || l === '>provision')).toHaveLength(3);
    expect(estate()).toEqual(['>estate:begin', '>estate:connect']);
    expect(playbook.calls).toBe(1);
  });
  it('says so when the setup behind an open Home failed, so that the session repairs it', async () => {
    answers.grant = () => ({ status: 503, body: { error: 'grant' } });
    expect((await secureHomeNoName({ token: 'new-i' }, { claimPendingNameVia: 'email', playbookLater: true, planesLater: true })).ok).toBe(true);
    expect(await personPlanesComing('new-i')).toBe(false);
    expect(estate()).toEqual(['>estate:begin']);
  });
  it('signs for the key the vault says it will provision, and binds only once that key was provisioned', async () => {
    const provision = held();
    let bound: { kmsKeyRef?: string } = {};
    await secureHomeNoName({ token: 'new-j0' }, { claimPendingNameVia: 'email' });   // the vault names no key: signed for after
    const signatures = log.filter((l) => l === '>sign').length;
    log = [];
    answers['server-info'] = () => ({ body: { serverId: 'urn:mcp:server:test', serverKey: KEY, kmsKeyRef: 'kek' } });
    answers.provision = async () => { await provision.gate; return { body: { ok: true, kmsKeyRef: 'kek' } }; };
    sent = (name, body) => { if (name === 'bind') bound = body as typeof bound; };
    const done = secureHomeNoName({ token: 'new-j' }, { claimPendingNameVia: 'email' });
    await vi.waitFor(() => expect(log.filter((l) => l === '<sign').length).toBe(signatures));
    expect(log).not.toContain('>bind');
    provision.open();
    await done;
    expect(log.filter((l) => l === '>sign')).toHaveLength(signatures);   // the same signatures, one of them earlier
    expect(bound.kmsKeyRef).toBe('kek');
  });
  it('a key that could not be provisioned is never bound, though its authorization was signed', async () => {
    answers['server-info'] = () => ({ body: { serverId: 'urn:mcp:server:test', serverKey: KEY, kmsKeyRef: 'kek' } });
    answers.provision = () => ({ status: 500, body: { ok: false, error: 'provision_failed' } });
    await secureHomeNoName({ token: 'new-k' }, { claimPendingNameVia: 'email' });
    expect(log).not.toContain('>bind');
    expect(personPlanesInPlace('new-k')).toBe(false);
  });
  it('another key than the one said is signed for itself', async () => {
    let bound: { kmsKeyRef?: string } = {};
    await secureHomeNoName({ token: 'new-l0' }, { claimPendingNameVia: 'email' });
    const signatures = log.filter((l) => l === '>sign').length;
    log = [];
    answers['server-info'] = () => ({ body: { serverId: 'urn:mcp:server:test', serverKey: KEY, kmsKeyRef: 'kek-old' } });
    sent = (name, body) => { if (name === 'bind') bound = body as typeof bound; };
    await secureHomeNoName({ token: 'new-l' }, { claimPendingNameVia: 'email' });
    expect(bound.kmsKeyRef).toBe('kek');
    expect(log.filter((l) => l === '>sign')).toHaveLength(signatures + 1);
  });
  it('leaves a returning person’s sign-in as it was: nothing is asked of the estate before the session', async () => {
    answers.bootstrap = () => ({ body: { ok: true, agent: AGENT, alreadyDeployed: true } });
    expect((await secureHomeNoName({ token: 'back' }, { claimPendingNameVia: 'email', playbookLater: true })).ok).toBe(true);
    await settled();
    expect(estate()).toEqual([]);
    expect(personPlanesInPlace('back')).toBe(false);
  });
});
