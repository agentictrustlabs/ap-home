// Audit 2026-12-02 H-4 (the Home mints plan-bound mandates) and P6-2 (a one-prompt batch co-approves only what it showed).
import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/chain', () => ({
  CHAIN_ID: 34348,
  CONTRACTS: {
    delegationManager: '0x710cb1bf08c234df397e0910331e0a29710ef4f7',
    timestampEnforcer: '0x73a7b878168b7de48677617179a8be894f0dfe96',
    allowedTargetsEnforcer: '0x2156311097a936de1916a878bf53bfd43c7b5715',
    allowedMethodsEnforcer: '0xdbb2e47793393c499efb0f3fcbf6ca8669791a41',
    valueEnforcer: '0x8759c1a6cebf1d5069e9434ef46327bf2ef69975',
    paymentEnforcer: '0x07fa0ae59fde4b7ce8962d6fe7a1d648ec3dd5ce',
    digestBindingEnforcer: '0xa3bb9bcc9b2f6f2419e1abe5ed6fd5399b9e68e1',
  },
  // domain.ts (reached through inbox-delivery's VAULT_SERVER_ID) reads the subregistry table at load.
  PERMISSIONLESS_SUBREGISTRIES: {},
}));
vi.mock('../csrf', () => ({ ensureCsrfToken: async () => 't', csrfHeaders: () => ({}) }));

const { mintMandate, mintApprovedMandate, mandateCaveats } = await import('./ask');
const { readDigestBindings, deriveMandate, capabilityHandler } = await import('@agenticprimitives/delegation');

const WORKSPACE = '0xee11dfb02e4a02630be512886305df5c68fd682c' as const;
const HARNESS = '0xd34c3fbc89706dd57d426546dcebd3ba926ede35' as const;
const DB = '0xa3bb9bcc9b2f6f2419e1abe5ed6fd5399b9e68e1';
const NOW = Math.floor(Date.now() / 1000);
const PLAN = `0x${'9a'.repeat(32)}` as const;
const reply = (extra: Record<string, unknown> = {}) => ({
  kind: 'authority_required' as const, runRef: 'r', delegate: HARNESS, delegator: WORKSPACE,
  capability: 'organization.team.create', stepRef: 's0', summary: '',
  requirement: {
    type: 'urn:ap:rar:capability', actions: ['organization.team.create'], locations: [WORKSPACE],
    intentDigest: `0x${'ab'.repeat(32)}` as const, planDigest: PLAN, validAfter: NOW - 60, validUntil: NOW + 3600,
  },
  ...extra,
});

describe('the Home mints a mandate bound to the checked plan (audit H-4)', () => {
  it('a signed root mandate carries the plan binding the runtime asked for, beside the intent', async () => {
    const wire = await mintMandate(reply() as never, async () => `0x${'cd'.repeat(65)}`);
    expect(readDigestBindings(wire.caveats as never, DB)).toEqual({ intent: `0x${'ab'.repeat(32)}`, plan: PLAN });
  });
  it('binds exactly what deriveMandate binds for a child of the same requirement', () => {
    const enforcers = {
      delegationManager: '0x710cb1bf08c234df397e0910331e0a29710ef4f7', timestamp: '0x73a7b878168b7de48677617179a8be894f0dfe96',
      allowedTargets: '0x2156311097a936de1916a878bf53bfd43c7b5715', allowedMethods: '0xdbb2e47793393c499efb0f3fcbf6ca8669791a41',
      value: '0x8759c1a6cebf1d5069e9434ef46327bf2ef69975', digestBinding: DB,
    };
    const req = { ...reply().requirement, offerDigest: `0x${'0f'.repeat(32)}` };
    const parent = { delegator: WORKSPACE, delegate: HARNESS, authority: `0x${'ff'.repeat(32)}`, caveats: [], salt: 1n, signature: '0x' };
    const child = deriveMandate({ requirement: req as never, parentRequirement: req as never, parent: parent as never, grantee: HARNESS, enforcers: enforcers as never, handlers: new Map([[req.type, { type: req.type, isSubset: () => true, toCaveats: capabilityHandler.toCaveats }]]) as never, chainId: 34348, delegationManager: enforcers.delegationManager as never, salt: 2n } as never);
    expect(child.ok).toBe(true);
    if (child.ok) expect(mandateCaveats(req as never, enforcers as never)).toEqual(child.delegation.caveats);
  });
});

describe('a one-prompt batch co-approves only digests the card showed (audit P6-2)', () => {
  const SIB = `0x${'5e'.repeat(32)}` as const;
  it('refuses a sibling digest that was not shown — before anything is built or signed', async () => {
    let signed = 0;
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await expect(mintApprovedMandate(reply({ alsoApprove: [{ purpose: 'the invitation grant', digest: SIB }] }) as never, async () => { signed++; return '0x'; }, { token: 't' }, []))
      .rejects.toThrow(/nothing was signed/);
    expect(signed).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('refuses a sibling with no words, which no card can show', async () => {
    await expect(mintApprovedMandate(reply({ alsoApprove: [{ purpose: ' ', digest: SIB }] }) as never, async () => '0x', { token: 't' }, [SIB]))
      .rejects.toThrow(/did not describe/);
  });
  it('approves the mandate and the shown sibling in one batch', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', async (_u: string, init: RequestInit) => {
      const b = JSON.parse(init.body as string) as Record<string, unknown>;
      bodies.push(b);
      return new Response(JSON.stringify(b.userOp ? { ok: true } : { ok: true, userOpHash: `0x${'11'.repeat(32)}`, userOp: {} }));
    });
    const wire = await mintApprovedMandate(reply({ alsoApprove: [{ purpose: 'the invitation grant', digest: SIB }] }) as never, async () => `0x${'cd'.repeat(65)}`, { token: 't' }, [SIB]);
    expect((bodies[0]!.digests as string[]).slice(1)).toEqual([SIB]);
    expect(readDigestBindings(wire.caveats as never, DB).plan).toBe(PLAN);
  });
});
