// The naming service's one answer to "can this name be claimed": every reason, from the rules the claim paths run.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { domainRefusal, labelFormRefusal, labelReservedRefusal, makeNameCheckGet, nameClaimCheck, type NameCheckDeps } from './name-check';
import { approveNameState, fetchNameCheck, nameCheckMessage, nameCheckOf, type NameCheckReason } from '../../src/lib/name-check';
import { nameTakenReturnUrl } from '../../src/lib/naming-return';

const OWNER = '0x' + 'a1'.repeat(20);
/** DNS as a table: host → the record types it has. Anything else does not exist. `down` fails every question. */
const dns = (hosts: Record<string, string[]>, opts: { down?: boolean; txt?: Record<string, string> } = {}): typeof fetch => (async (input: RequestInfo | URL) => {
  if (opts.down) return new Response('no', { status: 502 });
  const u = new URL(String(input)), host = u.searchParams.get('name')!, type = u.searchParams.get('type')!;
  if (type === 'TXT') return Response.json({ Status: 0, Answer: opts.txt?.[host] ? [{ type: 16, data: `"${opts.txt[host]}"` }] : [] });
  return hosts[host]?.includes(type) ? Response.json({ Status: 0, Answer: [{ data: 'x' }] }) : Response.json({ Status: 3 });
}) as typeof fetch;
const never = async () => { throw Error('must not be asked'); };
const deps = (over: Partial<NameCheckDeps> = {}): NameCheckDeps => ({
  rule: 'exact', route: 'commons', claimableHere: () => true, takenHere: never as never,
  deskState: async () => 'available', ownerClaim: async () => null, fetchFn: dns({}), ...over });
const ask = (label: string, over: Partial<NameCheckDeps> = {}, owner: string | null = null) => nameClaimCheck({ label, tld: 'me', owner }, deps(over));

describe('every reason a claim would be refused', () => {
  it('free', async () => {
    expect(await ask('sam-rider')).toEqual({ label: 'sam-rider', name: 'sam-rider.me', claimable: true, reason: null, message: 'sam-rider.me is free.' });
  });
  it.each(['ab', '-sam', 'sam-', 'Sam', 'sam rider', 'sam.rider', 'x'.repeat(64), ''])('invalid: %j, and nothing else is asked', async (label) => {
    const c = await ask(label, { deskState: never as never, fetchFn: never as never });
    expect([c.claimable, c.reason]).toEqual([false, 'invalid']);
  });
  it('reserved: a label no name may take', async () => {
    const c = await ask('www', { deskState: never as never, fetchFn: never as never });
    expect([c.claimable, c.reason]).toEqual([false, 'reserved']);
    expect((await ask('sam-rider', { deskState: async () => 'unclaimable' })).reason).toBe('reserved');
  });
  it('taken: at the name desk, or on this chain', async () => {
    expect((await ask('sam-rider', { deskState: async () => 'taken' })).reason).toBe('taken');
    expect((await ask('sam-rider', { deskState: async () => 'target' })).reason).toBe('taken');
    expect((await ask('sam-rider', { route: 'local', deskState: never as never, takenHere: async () => true })).reason).toBe('taken');
    expect((await ask('sam-rider', { route: 'local', deskState: never as never, takenHere: async () => false })).claimable).toBe(true);
  });
  it('internet domain: the name itself is registered, unless its holder says it is this owner’s', async () => {
    const site = { 'sam-rider.me': ['A'] };
    const c = await ask('sam-rider', { fetchFn: dns(site) }, OWNER);
    expect([c.claimable, c.reason]).toEqual([false, 'internet_domain']);
    expect(c.message).toBe("sam-rider.me is already a website address on the internet, so it can't be used as a name here. Choose another name.");
    expect(c.detail).toMatch(/_ens\.sam-rider\.me/); // the holder's instructions stay in `detail`
    for (const type of ['AAAA', 'MX', 'NS']) expect((await ask('sam-rider', { fetchFn: dns({ 'sam-rider.me': [type] }) })).reason).toBe('internet_domain');
    expect((await ask('sam-rider', { fetchFn: dns(site, { txt: { '_ens.sam-rider.me': 'a=' + OWNER } }) }, OWNER)).claimable).toBe(true);
    expect((await ask('sam-rider', { fetchFn: dns(site, { txt: { '_ens.sam-rider.me': 'a=' + OWNER } }) }, '0x' + 'b2'.repeat(20))).reason).toBe('internet_domain');
    expect((await ask('sam-rider', { fetchFn: dns(site, { txt: { '_ens.sam-rider.me': 'a=' + OWNER } }) })).reason).toBe('internet_domain'); // nobody asked as its holder
    expect((await ask('sam-rider', { fetchFn: dns({ 'sam-rider.com': ['A'] }) })).claimable).toBe(true); // `exact` looks at the name, not its cousins
  });
  it('the other rules: a cousin domain needs an email; off asks DNS nothing', async () => {
    const c = await ask('sam-rider', { rule: 'label', fetchFn: dns({ 'sam-rider.org': ['MX'] }) });
    expect([c.claimable, c.reason]).toEqual([false, 'domain_email_needed']);
    expect((await ask('sam-rider', { rule: 'label', fetchFn: dns({ 'sam-rider.me': ['A'] }) })).claimable).toBe(true);
    expect((await ask('sam-rider', { rule: 'off', fetchFn: never as never })).claimable).toBe(true);
  });
  it('already named: this owner has used their one name', async () => {
    const used = async () => ({ status: 409, error: 'already_claimed', detail: 'This agent already owns sam.me.' });
    expect((await ask('sam-rider', { ownerClaim: used }, OWNER)).reason).toBe('already_named');
    expect((await ask('sam-rider', { ownerClaim: used })).claimable).toBe(true); // asked of nobody
    expect((await ask('sam-rider', { deskState: async () => 'mine' }, OWNER)).reason).toBe('already_named');
  });
  it('not sold: this chain gives no name under that ending', async () => {
    expect((await ask('sam-rider', { route: 'local', claimableHere: () => false, deskState: never as never })).reason).toBe('not_sold');
  });
  it('could not check is never free: DNS, the chain, the desk, the owner’s claim, or no reachable desk', async () => {
    const down: Array<Partial<NameCheckDeps>> = [
      { fetchFn: dns({}, { down: true }) },
      { fetchFn: (async () => { throw Error('network'); }) as never },
      { deskState: async () => 'unknown' },
      { deskState: async () => { throw Error('desk'); } },
      { route: 'local', deskState: never as never, takenHere: async () => null },
      { route: 'local', deskState: never as never, takenHere: async () => { throw Error('rpc'); } },
      { route: 'unavailable', deskState: never as never },
      { ownerClaim: async () => ({ status: 503, error: 'claim_unavailable', detail: 'x' }) },
      { ownerClaim: async () => { throw Error('rpc'); } },
    ];
    for (const over of down) {
      const c = await ask('sam-rider', over, OWNER);
      expect([c.claimable, c.reason], JSON.stringify(Object.keys(over))).toEqual([false, 'unavailable']);
    }
    // a definite refusal still stands when something else could not be asked
    expect((await ask('sam-rider', { deskState: async () => 'taken', fetchFn: dns({}, { down: true }) })).reason).toBe('taken');
  });
});

describe('what the person reads', () => {
  const reasons: NameCheckReason[] = ['invalid', 'reserved', 'taken', 'internet_domain', 'domain_email_needed', 'already_named', 'not_sold', 'not_covered', 'unavailable'];
  it('is one plain sentence or two, with none of the naming service’s own words', () => {
    for (const r of [...reasons, null]) {
      const m = nameCheckMessage(r, 'sam-rider.me');
      expect(m, String(r)).not.toMatch(/\bENS\b|\bTXT\b|_ens|APrim|[Nn]amespace|AP Commons|\b[Aa]gent|0x[0-9a-f]{4}|registrar|subregistry|\bDNS\b/);
      expect(m.length).toBeLessThan(140);
    }
  });
  it('the sheet offers OK only on a yes, and treats "could not check" as neither', () => {
    expect(approveNameState(null)).toBe('checking');
    expect(approveNameState(nameCheckOf('sam', 'sam.me', null))).toBe('free');
    expect(approveNameState(nameCheckOf('sam', 'sam.me', 'unavailable'))).toBe('unknown');
    for (const r of reasons.filter((x) => x !== 'unavailable')) expect(approveNameState(nameCheckOf('sam', 'sam.me', r))).toBe('taken');
  });
  it('a broken or dishonest answer is "could not check"', async () => {
    const as = (body: unknown, status = 200) => fetchNameCheck('sam-rider', OWNER, (async () => new Response(JSON.stringify(body), { status })) as never);
    expect((await as({ label: 'sam-rider', name: 'sam-rider.me', claimable: true, reason: null, message: 'ok' })).claimable).toBe(true);
    for (const bad of [{}, { claimable: true }, { name: 'sam-rider.me', claimable: true, reason: 'taken', message: 'x' }, 'text']) expect((await as(bad)).reason).toBe('unavailable');
    expect((await as({ name: 'sam-rider.me', claimable: true, reason: null, message: 'ok' }, 500)).reason).toBe('unavailable');
    expect((await fetchNameCheck('sam-rider', null, (async () => { throw Error('offline'); }) as never)).reason).toBe('unavailable');
  });
  it('the app is told why, in the naming service’s word', () => {
    expect(nameTakenReturnUrl('https://teams.example/', 'sam-rider', 'internet_domain')).toBe('https://teams.example/?name_taken=sam-rider&why=internet_domain');
    expect(nameTakenReturnUrl('https://teams.example/', 'sam-rider', 'Not A Reason!')).toBe('https://teams.example/?name_taken=sam-rider');
    expect(nameTakenReturnUrl('https://teams.example/', 'sam-rider')).toBe('https://teams.example/?name_taken=sam-rider');
  });
});

describe('GET /connect/name-check', () => {
  const get = makeNameCheckGet(() => deps({ deskState: async (name) => (name === 'taken-name.me' ? 'taken' : 'available'), fetchFn: dns({ 'site-name.me': ['A'] }) }));
  const call = async (q: string) => { const r = await get({ request: new Request('https://home.example/connect/name-check?' + q), env: {} } as never); return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() }; };
  it('answers in one shape, for a label or a full name', async () => {
    expect(await call('name=sam-rider')).toEqual({ status: 200, cache: 'no-store', body: { label: 'sam-rider', name: 'sam-rider.me', claimable: true, reason: null, message: 'sam-rider.me is free.' } });
    expect((await call('name=Sam-Rider.me')).body).toMatchObject({ label: 'sam-rider', claimable: true });
    expect((await call('name=taken-name&owner=' + OWNER)).body).toEqual({ label: 'taken-name', name: 'taken-name.me', claimable: false, reason: 'taken', message: "taken-name.me is already somebody's name. Choose another name." });
    expect((await call('name=site-name&owner=' + OWNER)).body).toMatchObject({ claimable: false, reason: 'internet_domain', detail: expect.stringContaining('_ens.site-name.me') });
  });
  it('says invalid for anything that is not a label, and never checks it as something else', async () => {
    for (const q of ['', 'name=', 'name=ab', 'name=sam%20rider', 'name=sam.rider', 'name=sam.org', 'name=%3Cscript%3E']) {
      const { status, body } = await call(q);
      expect([status, body.claimable, body.reason], q).toEqual([200, false, 'invalid']);
    }
  });
});

describe('one copy of the rules', () => {
  const read = (f: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), f), 'utf8');
  it('the ticket and the free-name lookup run the check’s own functions, and keep no rule of their own', () => {
    for (const f of ['naming-ticket.ts', 'name.ts']) {
      const s = read(f);
      expect(s, f).toMatch(/from '\.\/name-check'/);
      expect(s, f).toMatch(/domainRefusal\(/);
      expect(s, f).not.toMatch(/cloudflare-dns\.com|labelClaimViolation\(|LABEL_RE\s*=/);
    }
    expect(read('naming-ticket.ts')).toMatch(/labelFormRefusal\(label\)/);
    expect(read('name.ts')).toMatch(/labelReservedRefusal\(/);
    expect(read('name-check.ts')).toMatch(/claimRefusal\(/); // the owner's one claim: the payment's own question
  });
  it('and answer with the same refusal', async () => {
    expect(labelFormRefusal('ab')).toMatchObject({ reason: 'invalid', error: 'bad_label', status: 400 });
    expect(labelFormRefusal('sam-rider')).toBeNull();
    expect(labelReservedRefusal('www', 'me')).toMatchObject({ reason: 'reserved', status: 400 });
    expect(await domainRefusal({ label: 'sam-rider', tld: 'me', owner: OWNER, rule: 'exact' }, dns({ 'sam-rider.me': ['A'] }))).toMatchObject({ reason: 'internet_domain', error: 'domain_registered', status: 403 });
    expect(await domainRefusal({ label: 'sam-rider', tld: 'me', owner: null, rule: 'exact' }, dns({}, { down: true }))).toMatchObject({ reason: 'unavailable', error: 'dns_unavailable', status: 503 });
    expect(await domainRefusal({ label: 'sam-rider', tld: 'org', owner: null, rule: 'label' }, dns({ 'sam-rider.com': ['NS'] }))).toMatchObject({ reason: 'domain_email_needed', error: 'domain_protected', domain: 'sam-rider.com', status: 402 });
  });
});
