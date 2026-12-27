import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estateMembershipHost } from './estate-membership-host.mts';

test('the membership host refuses settings that do not match the issuer vault’s pins', () => {
  const settings = { estate: 'hope', estateName: 'Hope', homeOrigin: 'https://home.example', chainId: 22,
    issuer: ('0x' + '1'.repeat(40)) as `0x${string}`, keyId: 'issuer-key:vc-jose:hope-connect-1', akcsKeyId: 'k' };
  const authority = { profile: { issuer: '0x' + '9'.repeat(40), resolver: '0x' + '2'.repeat(40), chainId: 22, predicate: '0x' + '1'.repeat(64) },
    facets: [settings.keyId, 'issuer-key:sd-jwt:hope-connect-1'] } as never;
  assert.throws(() => estateMembershipHost(settings, authority, 'a'.repeat(64)), /membership_host_pins/);
});

// ── the operator's ports ────────────────────────────────────────────────────────────────────────────────────────
import { credentialStatusHead } from '@agenticprimitives/verifiable-credentials';
import { decodeFunctionData } from 'viem';
import { statusCommitmentCall, statusProfileAbi } from '../../apps/vault/src/issuer-publication-journal.ts';
import { custodyReader, estateMembershipApprover, memberCustodyRule, membershipApproverReads, membershipListener, statusSubmission } from './estate-membership-host.mts';

const hex = (c: string, n = 40) => ('0x' + c.repeat(n)) as `0x${string}`;
const member = hex('3'), eoa = hex('7'), passkey = hex('8', 64);
const connection = { estate: 'hope', chainId: 22, member, operation: hex('a', 64), observedAt: 1000, expiresAt: 1300 };

test('the member rule is the custody test, read by the operator: custodian or passkey of the member’s agent, on this estate only', async () => {
  const asked: unknown[] = [];
  const chain = { custodians: new Set([eoa]), passkeys: new Set([passkey]), down: false };
  const reader = custodyReader({ readContract: async (input) => {
    asked.push([input.address, input.functionName, input.args[0]]);
    if (chain.down) throw Error('rpc');
    return input.functionName === 'isCustodian' ? chain.custodians.has(input.args[0]) : chain.passkeys.has(input.args[0]);
  } });
  const accept = memberCustodyRule({ estate: 'hope', chainId: 22 }, reader);
  assert.equal(await accept(connection, { kind: 'eoa', address: eoa }), true);
  assert.equal(await accept(connection, { kind: 'passkey', digest: passkey }), true);
  assert.deepEqual(asked, [[member, 'isCustodian', eoa], [member, 'hasPasskey', passkey]]);
  // A credential that does not custody this agent, another chain, another estate: not a member.
  assert.equal(await accept(connection, { kind: 'eoa', address: hex('9') }), false);
  assert.equal(await accept(connection, { kind: 'passkey', digest: hex('9', 64) }), false);
  assert.equal(await accept({ ...connection, chainId: 23 }, { kind: 'eoa', address: eoa }), false);
  assert.equal(await accept({ ...connection, estate: 'other' }, { kind: 'eoa', address: eoa }), false);
  // An unreadable chain is no answer about the person: "unread", which the issuer turns into "not yet" (spec 466 L47).
  chain.down = true;
  await assert.rejects(accept(connection, { kind: 'eoa', address: eoa }), /^Error: custody_unread$/);
});

test('submit is composed from the journal’s call, the finality reader and the issuer’s sender, and sends once', async () => {
  const issuer = hex('1'), resolver = hex('2'), predicate = hex('1', 64);
  const profile = { issuer, resolver, chainId: 22, predicate } as const;
  const head = credentialStatusHead('eip155:22:' + issuer, 1, []);
  const call = statusCommitmentCall(profile, head);
  const chain = { time: 1_800_000_000_000, tip: 10n, final: 9n, latest: hex('0', 64), finalized: hex('0', 64), nonce: 4n };
  const rows = new Map<string, { data: unknown; rev: number; deleted: boolean }>();
  const vault = {
    readStored: async (_o: string, r: string) => rows.get(r) ?? null,
    writeGuarded: async (_o: string, r: string, data: unknown, cond: { expectRev?: number }) => {
      if ((rows.get(r)?.rev ?? -1) !== cond.expectRev) throw Error('unexpected');
      rows.set(r, { data, rev: (rows.get(r)?.rev ?? -1) + 1, deleted: false });
    },
  };
  const sent: unknown[] = [];
  const submit = statusSubmission({ profile, vault: vault as never, now: () => chain.time, nonce: async () => chain.nonce,
    reader: {
      getChainId: async () => 22,
      getBlock: async (input) => {
        const n = 'blockNumber' in input ? input.blockNumber : input.blockTag === 'latest' ? chain.tip : chain.final;
        return { number: n, hash: hex(n === chain.tip ? 'e' : 'f', 64), timestamp: BigInt(chain.time / 1000) - (n === chain.tip ? 1n : 20n) };
      },
      readContract: async (input) => {
        assert.deepEqual([input.address, input.functionName, input.args], [resolver, 'getBytes32Property', [issuer, predicate]]);
        return input.blockNumber === chain.tip ? chain.latest : chain.finalized;
      },
    },
    send: async (sender, c, what, pin) => {
      sent.push([sender, c.to, c.value, pin?.nonce, what]);
      const { functionName, args } = decodeFunctionData({ abi: statusProfileAbi, data: c.data });
      assert.equal(functionName, 'setBytes32Property');
      chain.latest = args[2] as `0x${string}`; chain.nonce++;
    },
  });
  const publication = { operation: hex('a', 64), head, commitment: call.commitment };
  assert.equal(await submit(publication), 'pending');
  assert.equal(await submit(publication), 'pending');     // mined, not final: the chain is read, nothing is sent
  assert.deepEqual(sent, [[issuer, resolver, 0n, 4n, 'publish the status commitment']]);
  chain.finalized = chain.latest;
  assert.equal(await submit(publication), 'final');
  assert.equal(sent.length, 1);
});

test('the approver’s connection is the kept observation with its own custody read now; no record, no connection', async () => {
  const custodians = new Set([eoa]);
  const reader = custodyReader({ readContract: async (input) => custodians.has(input.args[0]) });
  const kept = { type: 'member' as const, connection, custody: { kind: 'eoa' as const, address: eoa },
    evidence: { kind: 'custody-session' as const, custody: { kind: 'eoa' as const, address: eoa } }, badge: { credential: { id: 'c' }, definition: {}, policy: {}, reservation: { operation: connection.operation } } };
  // The facet as the chain carries it: the whole signed document.
  const publicKeyJwk = { kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43) };
  const facet = { live: { type: 'IssuerKeyFacetV1', subjectAgent: hex('9'), keyId: 'k', suite: 'es256-vc-jose', validFrom: '2026-12-01T00:00:00.000Z', publicKeyJwk, credentialTypes: ['OpenBadgeCredential'] } as never };
  const host = { kept: async (operation: string) => operation === connection.operation ? kept : null };
  const reads = membershipApproverReads(host as never, { custody: reader, facet: async () => facet.live });
  const order = { kind: 'estate-membership', credentialType: 'urn:ap:EstateMembership', member, subject: hex('1'), operation: connection.operation,
    keyId: 'issuer-key:vc-jose:hope-connect-1', akcsKeyId: 'k' } as never;
  // The kept credential goes on with the answer, so the authority reads custody of it again itself (spec 465 §6.2.3).
  assert.deepEqual(await reads.readConnection(order), { ...connection, accepted: true, custody: true, credential: kept.custody });
  // The badge gets the facet's five public fields and no other: the badge check accepts exactly these (the whole
  // document was refused by its shape on every approval).
  assert.deepEqual(await reads.readApprovedBadge(order), { ...kept.badge,
    facet: { subjectAgent: hex('9'), keyId: 'k', suite: 'es256-vc-jose', publicKeyJwk, credentialTypes: ['OpenBadgeCredential'] } });
  // The credential was retired since the connection was observed: the approver's own read says so.
  custodians.clear();
  assert.deepEqual(await reads.readConnection(order), { ...connection, accepted: false, custody: false, credential: kept.custody });
  // Another member's order, an unknown operation, a facet that is not live: nothing to approve.
  assert.equal(await reads.readConnection({ ...(order as object), member: hex('4') } as never), null);
  assert.equal(await reads.readConnection({ ...(order as object), operation: hex('b', 64) } as never), null);
  facet.live = null as never;
  assert.equal(await reads.readApprovedBadge(order), null);
  // The composed approver denies an unauthenticated request before any read.
  const approver = estateMembershipApprover(host as never, { origin: 'https://approver.example', caller: { tokenHash: hex('c', 64), validFrom: 1, expiresAt: 2 },
    config: () => { throw Error('unread'); }, now: () => 1, accredited: async () => false, mandate: async () => null, custody: reader, facet: async () => null });
  assert.equal((await approver(new Request('https://approver.example/v1/credential-issue-grants', { method: 'POST', body: '{}' }))).status, 403);
});

test('the loopback listener carries the three calls to the endpoint and refuses everything else', async () => {
  const seen: Array<{ url: string; authorization: string | null; body: string }> = [];
  const server = membershipListener(async (request) => {
    seen.push({ url: new URL(request.url).pathname, authorization: request.headers.get('authorization'), body: await request.text() });
    return Response.json({ state: 'pending' });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const { port } = server.address() as { port: number };
    const call = (path: string, headers: Record<string, string>, method = 'POST') => fetch('http://127.0.0.1:' + port + path,
      { method, headers, ...(method === 'POST' ? { body: '{"operation":"x"}' } : {}) });
    const ok = await call('/v1/estate-membership/advance', { 'content-type': 'application/json', 'x-ap-authorization': 'Bearer ' + 't'.repeat(43) });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { state: 'pending' });
    assert.deepEqual(seen, [{ url: '/v1/estate-membership/advance', authorization: 'Bearer ' + 't'.repeat(43), body: '{"operation":"x"}' }]);
    assert.equal(ok.headers.get('cache-control'), 'private, no-store');
    for (const [path, headers, method] of [
      ['/v1/estate-membership/approval', { 'content-type': 'application/json', 'x-ap-authorization': 'Bearer x' }, 'POST'],
      ['/v1/estate-membership/open', { 'content-type': 'application/json' }, 'POST'],
      ['/v1/estate-membership/open', { 'content-type': 'text/plain', 'x-ap-authorization': 'Bearer x' }, 'POST'],
      ['/v1/estate-membership/open', { 'x-ap-authorization': 'Bearer x' }, 'GET'],
    ] as const) assert.equal((await call(path, headers, method)).status, 403);
    assert.equal(seen.length, 1);
  } finally { await new Promise((done) => server.close(done)); }
});

test('the sender signs nothing when the account has moved past the pinned nonce', async () => {
  const { userOpSender } = await import('./agent-userop.mts');
  let signed = 0, submitted = 0;
  const send = userOpSender({
    client: { buildCallUserOp: async () => ({ userOp: { nonce: '0x7' }, userOpHash: hex('1', 64) }),
      submitCallUserOp: async () => { submitted++; return { receipt: { status: 'success', logs: [], transactionHash: hex('2', 64) } }; } } as never,
    rpcUrl: 'http://127.0.0.1:1', chainId: 22, entryPoint: hex('5'), paymaster: hex('6'),
    custodian: { signMessage: async () => { signed++; return '0x'; } } as never, relayer: {} as never, log: () => {},
  });
  await assert.rejects(send(hex('1'), { to: hex('2'), data: '0x' }, 'publish', { nonce: 6n }), /moved past the recorded nonce/);
  assert.deepEqual([signed, submitted], [0, 0]);
});

// ── the second row: Email Verified at the approver (Ring 0 spec 465 §6.3) ───────────────────────────────────────
test('the approver verifies the kept mailbox receipt itself, for this agent, and spends it once; anything less is not approved', async () => {
  const receipt = 'aGVhZGVy.cGF5bG9hZA.c2ln';
  const email = { ...connection, operation: hex('d', 64) };
  const kept = { type: 'email' as const, connection: email, evidence: { kind: 'mailbox-challenge' as const, receipt } };
  const host = { kept: async (operation: string) => operation === email.operation ? kept : null };
  const order = { kind: 'estate-membership', credentialType: 'urn:ap:EstateEmailVerified', member, subject: hex('1'), operation: email.operation,
    keyId: 'issuer-key:vc-jose:hope-connect-1', akcsKeyId: 'k' } as never;
  const seen = { ok: true as const, addressCommitment: 'c'.repeat(43), jti: 'j'.repeat(22), checkedAt: 990 };
  const spent = new Map<string, string>();
  const receipts = { claim: async (jti: string, operation: string) => { if (!spent.has(jti)) spent.set(jti, operation); return spent.get(jti) === operation; } };
  const asked: unknown[] = [];
  const verify = async (jws: string, expected: object) => { asked.push([jws, expected]); return seen; };
  const reads = (mailbox?: object, now = 1010) => membershipApproverReads(host as never,
    { custody: { isCustodian: async () => true, hasPasskey: async () => true }, facet: async () => null, now: () => now, ...(mailbox ? { mailbox: mailbox as never } : {}) });
  const pins = { origin: 'https://home.example', audience: 'estate-issuance' };
  const yes = { ...email, accepted: true, mailbox: true, receipt }, no = { ...email, accepted: false, mailbox: false, receipt };

  assert.deepEqual(await reads({ ...pins, verifyMailboxReceipt: verify, receipts }).readConnection(order), yes);
  assert.deepEqual(asked, [[receipt, { estate: 'hope', origin: pins.origin, audience: pins.audience, agent: 'eip155:22:' + member, now: 1010 }]]);
  // The same issuance read again is still approved; the receipt is spent for this operation only.
  assert.deepEqual(await reads({ ...pins, verifyMailboxReceipt: verify, receipts }).readConnection(order), yes);
  // No verifier, no ledger, no mailbox port at all: custody of the agent does not stand in for the mailbox.
  assert.deepEqual(await reads().readConnection(order), no);
  assert.deepEqual(await reads({ ...pins, receipts }).readConnection(order), no);
  assert.deepEqual(await reads({ ...pins, verifyMailboxReceipt: verify }).readConnection(order), no);
  // Expired by the verifier, expired by the approver's own clock, and a receipt for another agent.
  assert.deepEqual(await reads({ ...pins, verifyMailboxReceipt: async () => ({ ok: false, reason: 'expired' }), receipts }).readConnection(order), no);
  assert.deepEqual(await reads({ ...pins, verifyMailboxReceipt: verify, receipts }, 990 + 300).readConnection(order), no);
  assert.deepEqual(await reads({ ...pins, verifyMailboxReceipt: async (_j: string, e: { agent: string }) =>
    e.agent === 'eip155:22:' + hex('4') ? seen : { ok: false, reason: 'agent' }, receipts }).readConnection(order), no);
  // A jti another issuance already spent.
  const other = { claim: async (_jti: string, operation: string) => operation === hex('e', 64) };
  assert.deepEqual(await reads({ ...pins, verifyMailboxReceipt: verify, receipts: other }).readConnection(order), no);
  // A member order is never answered from an email issuance, and the reverse.
  assert.equal(await reads({ ...pins, verifyMailboxReceipt: verify, receipts }).readConnection({ ...(order as object), credentialType: 'urn:ap:EstateMembership' } as never), null);
  assert.equal(await reads({ ...pins, verifyMailboxReceipt: verify, receipts }).readConnection({ ...(order as object), credentialType: 'urn:ap:Other' } as never), null);
});

// ── the issuer's clock (Ring 0 spec 465 §6.2.0) ─────────────────────────────────────────────────────────────────
import { publicationClock } from './estate-membership-host.mts';

test('the publication clock ticks at fixed wall-clock times, one tick at a time, and never for a request', async (t) => {
  assert.throws(() => publicationClock({ tick: async () => {} }, 500), /publication_clock_invalid/);
  // The observer keeps one reading for 180 seconds: a clock that slow leaves stretches with no fresh witness.
  assert.throws(() => publicationClock({ tick: async () => {} }, 300_000), /publication_clock_invalid/);
  assert.throws(() => publicationClock({ tick: async () => {} }, 180_000), /publication_clock_invalid/);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let time = 1_800_000_030_000, ticks = 0;
  let release: (() => void) | undefined;
  const stop = publicationClock({ tick: () => { ticks++; return new Promise<void>((r) => { release = r; }); } }, 120_000, () => time);
  const advance = async (ms: number) => { time += ms; t.mock.timers.tick(ms); await new Promise((r) => setImmediate(r)); };
  assert.equal(ticks, 0);                             // constructing it publishes nothing
  await advance(29_999);
  assert.equal(ticks, 0);
  await advance(60_001);                              // 1_800_000_120_000 is the first multiple of two minutes
  assert.equal(ticks, 1);
  await advance(240_000);                             // the first tick has not returned: no second one beside it
  assert.equal(ticks, 1);
  release!();
  await advance(0);                                   // it returns; the next fixed time is armed
  await advance(119_999);
  assert.equal(ticks, 1);
  await advance(1);
  assert.equal(ticks, 2);
  release!();
  await advance(0);
  stop();
  await advance(600_000);
  assert.equal(ticks, 2);
});
