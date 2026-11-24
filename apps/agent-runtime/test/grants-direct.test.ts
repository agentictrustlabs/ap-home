// Spec 400 W2 (B4) — the grants screen's read and the revocation's wire, WITHOUT the Ask. An estate with no harness
// agent (Global.Church: HARNESS_AGENT_SA unset on both estates) answered the whole screen "HARNESS_AGENT_SA not
// configured"; these reads need none, and are gated only by the asker's own agent or their on-chain stewardship.
import { describe, it, expect, vi } from 'vitest';
import type { Address } from 'viem';
import { grantsAuditFor, grantWireForRevoke } from '../src/grants-direct.js';

const STEWARD = '0x1111111111111111111111111111111111111111' as Address;
const ORG = '0xd6f7b79ae8b067d15995d55d374d69563c761f2d';
const STRANGER_ORG = '0x2222222222222222222222222222222222222222';
const DIGEST = `0x${'ab'.repeat(32)}`;

const grants = [
  { kind: 'app', holder: 'gather27', what: 'reads the records the grant scopes', digest: DIGEST, revoked: false, source: 'read.grant' },
  { kind: 'member', holder: '0x3333333333333333333333333333333333333333', what: 'member access (member)', digest: `0x${'cd'.repeat(32)}`, revoked: false, source: 'org.invite:agent:0x33' },
  { kind: 'runtime', holder: '0x4444444444444444444444444444444444444444', what: 'messaging.topic.post to anyone until 2027-01-01', digest: `0x${'ef'.repeat(32)}`, revoked: true, source: 'standing.grant' },
];
const deps = () => ({
  readableVaults: vi.fn(async (asker: string) => [{ subject: asker, name: 'you (your own records)', why: 'self' as const }, { subject: ORG, name: 'livermore gather', why: 'stewardship' as const }]),
  auditGrants: vi.fn(async () => grants),
  nameOf: vi.fn(async () => null),
  grantWireByDigest: vi.fn(async (holder: string, digest: string) => (digest === DIGEST ? { wire: { delegator: holder, delegate: '0x5555555555555555555555555555555555555555' }, hash: digest, source: 'read-grant:gather27' } : null)),
});

describe('grantsAuditFor — the grants screen with no harness agent', () => {
  it('lists every grant an org the asker stewards issued (apps, members, runtimes), live and revoked', async () => {
    const d = deps();
    const r = await grantsAuditFor(d, STEWARD, ORG);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(d.auditGrants).toHaveBeenCalledWith(ORG);
    expect(r.value.why).toBe('stewardship');
    expect(r.value.subjectName).toBe('livermore gather');
    expect(r.value.total).toBe(3);
    expect(r.value.count).toBe(2);
    expect(r.value.grants.map((g) => g.kind)).toEqual(['app', 'member', 'runtime']);
  });
  it('defaults to the asker\'s own agent', async () => {
    const d = deps();
    const r = await grantsAuditFor(d, STEWARD);
    expect(r.ok && r.value.why).toBe('self');
    expect(d.auditGrants).toHaveBeenCalledWith(STEWARD.toLowerCase());
  });
  it('refuses an agent the asker does not steward (403), and never reads its grants', async () => {
    const d = deps();
    const r = await grantsAuditFor(d, STEWARD, STRANGER_ORG);
    expect(r).toMatchObject({ ok: false, status: 403 });
    expect(d.auditGrants).not.toHaveBeenCalled();
  });
  it('says so when the runtime has no audit seam (503), rather than an empty list', async () => {
    const r = await grantsAuditFor({ readableVaults: deps().readableVaults }, STEWARD, ORG);
    expect(r).toMatchObject({ ok: false, status: 503 });
  });
});

describe('grantWireForRevoke — the wire its issuer revokes on chain', () => {
  it('hands a steward the wire of a grant their org issued', async () => {
    const r = await grantWireForRevoke(deps(), STEWARD, ORG, DIGEST);
    expect(r.ok).toBe(true);
    if (r.ok) expect((r.value.wire as { delegator: string }).delegator).toBe(ORG);
  });
  it('refuses an agent the asker does not steward', async () => {
    const d = deps();
    expect(await grantWireForRevoke(d, STEWARD, STRANGER_ORG, DIGEST)).toMatchObject({ ok: false, status: 403 });
    expect(d.grantWireByDigest).not.toHaveBeenCalled();
  });
  it('404s an unknown digest and 400s a malformed request', async () => {
    expect(await grantWireForRevoke(deps(), STEWARD, ORG, `0x${'00'.repeat(32)}`)).toMatchObject({ ok: false, status: 404 });
    expect(await grantWireForRevoke(deps(), STEWARD, ORG, 'nope')).toMatchObject({ ok: false, status: 400 });
    expect(await grantWireForRevoke(deps(), STEWARD, 'livermore', DIGEST)).toMatchObject({ ok: false, status: 400 });
  });
  it('refuses a wire whose delegator is not the subject', async () => {
    const d = { ...deps(), grantWireByDigest: vi.fn(async () => ({ wire: { delegator: STRANGER_ORG }, hash: DIGEST, source: 'x' })) };
    expect(await grantWireForRevoke(d, STEWARD, ORG, DIGEST)).toMatchObject({ ok: false, status: 403 });
  });
});
