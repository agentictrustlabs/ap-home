// Audit 2026-12-02 H-4 (the Home mints plan-bound mandates) and P6-2 (a one-prompt batch co-approves only what it showed).
import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/chain', () => ({
  CHAIN_ID: 34348,
  CHAIN: undefined,
  CONTRACTS_GENERATION: 4,
  CONTRACTS: {
    entryPoint: '0x107060f796bdf2495c6ce9074ed49fe785bffe0b',
    approvedHashRegistry: '0x0000000000000000000000000000000000000a11',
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

const { mintMandate, mintApprovedMandate, mandateCaveats, voiceApproval, assertPlanBound, isPlanBound } = await import('./ask');
const { buildApproveHashCall, buildExecuteBatchCallData } = await import('@agenticprimitives/agent-account');
const { getUserOperationHash } = await import('viem/account-abstraction');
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
    const signedHashes: string[] = [];
    vi.stubGlobal('fetch', async (_u: string, init: RequestInit) => {
      const b = JSON.parse(init.body as string) as Record<string, unknown>;
      bodies.push(b);
      return new Response(JSON.stringify(b.userOp ? { ok: true } : { ok: true, ...batchFor(b.digests as `0x${string}`[]) }));
    });
    const { wire } = await mintApprovedMandate(reply({ alsoApprove: [{ purpose: 'the invitation grant', digest: SIB }] }) as never, async (h) => { signedHashes.push(h); return `0x${'cd'.repeat(65)}`; }, { token: 't' }, [SIB]);
    expect((bodies[0]!.digests as string[]).slice(1)).toEqual([SIB]);
    expect(readDigestBindings(wire.caveats as never, DB).plan).toBe(PLAN);
    expect(signedHashes).toEqual([batchFor(bodies[0]!.digests as `0x${string}`[]).userOpHash]);
  });
});

// AN INDEPENDENT ORACLE for "what the runtime would build": the agent-account helpers the runtime uses for the calls, and
// viem's own EntryPoint v0.9 hash (not the Home's code) for the hash.
const EP = '0x107060f796bdf2495c6ce9074ed49fe785bffe0b' as const;
const PM = '0x0000000000000000000000000000000000000b0b';
function batchFor(digests: `0x${string}`[], tamper?: (calls: { to: `0x${string}`; value: bigint; data: `0x${string}` }[]) => typeof calls) {
  let calls = digests.map((d) => buildApproveHashCall('0x0000000000000000000000000000000000000a11', d, { generation: 4, account: WORKSPACE } as never) as { to: `0x${string}`; value: bigint; data: `0x${string}` });
  if (tamper) calls = tamper(calls);
  const callData = buildExecuteBatchCallData(calls as never);
  const op = { sender: WORKSPACE, nonce: 7n, callData, callGasLimit: 300000n, verificationGasLimit: 500000n, preVerificationGas: 60000n, maxPriorityFeePerGas: 100000000n, maxFeePerGas: 300000000n, paymaster: PM, paymasterVerificationGasLimit: 50000n, paymasterPostOpGasLimit: 0n, paymasterData: '0x' as const, signature: '0x' as const };
  const userOpHash = getUserOperationHash({ userOperation: op as never, entryPointAddress: EP, entryPointVersion: '0.9' as never, chainId: 34348 });
  const hex = (v: bigint, n: number) => v.toString(16).padStart(n * 2, '0');
  const userOp = {
    sender: WORKSPACE, nonce: '7', initCode: '0x', callData,
    accountGasLimits: `0x${hex(500000n, 16)}${hex(300000n, 16)}`, preVerificationGas: '60000',
    gasFees: `0x${hex(100000000n, 16)}${hex(300000000n, 16)}`, paymasterAndData: `${PM}${hex(50000n, 16)}${hex(0n, 16)}`, signature: '0x',
  };
  return { userOp, userOpHash };
}

describe('a root mandate is plan-bound or it is not minted (audit H-4 review)', () => {
  it('requires a digest string and a configured binding enforcer before signing', () => {
    const { requirement } = reply();
    // A JSON array can stringify to the digest but is not a bytes32 string on the wire.
    const malformed = { ...requirement, planDigest: [PLAN] } as unknown as typeof requirement;
    expect(isPlanBound(malformed)).toBe(false);
    expect(() => assertPlanBound(malformed, DB)).toThrow(/not bound to a checked plan/);
    for (const enforcer of ['', '0x01', 'undefined', `0x${'00'.repeat(20)}`]) {
      expect(() => assertPlanBound(requirement, enforcer)).toThrow(/enforcer/);
    }
  });
  const unplanned = () => { const r = reply(); delete (r.requirement as { planDigest?: string }).planDigest; return r; };
  it('mintMandate refuses a requirement with no plan digest, and signs nothing', async () => {
    let signed = 0;
    await expect(mintMandate(unplanned() as never, async () => { signed++; return '0x'; })).rejects.toThrow(/not bound to a checked plan/);
    expect(signed).toBe(0);
  });
  it('the batch helper refuses it too, before anything is built', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await expect(mintApprovedMandate(unplanned() as never, async () => '0x', { token: 't' }, [])).rejects.toThrow(/not bound to a checked plan/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('the one-prompt batch is decoded and held to the displayed approvals before signing (audit P6-2 review)', () => {
  const SIB = `0x${'5e'.repeat(32)}` as const;
  const OTHER = `0x${'66'.repeat(32)}` as const;
  const run = async (built: (digests: `0x${string}`[]) => Record<string, unknown>) => {
    let signed = 0;
    vi.stubGlobal('fetch', async (_u: string, init: RequestInit) => {
      const b = JSON.parse(init.body as string) as Record<string, unknown>;
      return new Response(JSON.stringify(b.userOp ? { ok: true } : { ok: true, ...built(b.digests as `0x${string}`[]) }));
    });
    const out = await mintApprovedMandate(reply({ alsoApprove: [{ purpose: 'the invitation grant', digest: SIB }] }) as never, async () => { signed++; return `0x${'cd'.repeat(65)}`; }, { token: 't' }, [SIB]).then(() => 'ok', (e: Error) => e.message);
    return { out, signed };
  };
  it('an undisplayed extra approval in the operation is refused, nothing signed', async () => {
    const r = await run((d) => batchFor([...d, OTHER]));
    expect(r.out).toMatch(/nothing was signed/);
    expect(r.signed).toBe(0);
  });
  it('a different approval in place of a displayed one is refused', async () => {
    const r = await run((d) => batchFor([d[0]!, OTHER]));
    expect(r.out).toMatch(/nothing was signed/);
    expect(r.signed).toBe(0);
  });
  it('a hash that is not the operation\'s own is refused', async () => {
    const r = await run((d) => ({ ...batchFor(d), userOpHash: batchFor([d[0]!, OTHER]).userOpHash }));
    expect(r.out).toMatch(/nothing was signed/);
    expect(r.signed).toBe(0);
  });
  it('an operation from another sender is refused', async () => {
    const r = await run((d) => { const b = batchFor(d); return { ...b, userOp: { ...b.userOp, sender: HARNESS } }; });
    expect(r.signed).toBe(0);
  });
  it('a call that sends value is refused', async () => {
    const r = await run((d) => batchFor(d, (calls) => calls.map((c, i) => (i === 0 ? { ...c, value: 1n } : c))));
    expect(r.signed).toBe(0);
  });
});

describe('voice approval with siblings (audit P6-2 review — restore before rollout)', () => {
  const SIB = `0x${'5e'.repeat(32)}` as const;
  it('a spoken approve approves the siblings it SAID, and the batch goes through', async () => {
    const r = reply({ alsoApprove: [{ purpose: 'the invitation grant', digest: SIB }] });
    const v = voiceApproval(r as never);
    expect(v.words).toMatch(/also approves: the invitation grant/);
    let signed = 0;
    vi.stubGlobal('fetch', async (_u: string, init: RequestInit) => {
      const b = JSON.parse(init.body as string) as Record<string, unknown>;
      return new Response(JSON.stringify(b.userOp ? { ok: true } : { ok: true, ...batchFor(b.digests as `0x${string}`[]) }));
    });
    await mintApprovedMandate(r as never, async () => { signed++; return `0x${'cd'.repeat(65)}`; }, { token: 't' }, v.digests);
    expect(signed).toBe(1);
  });
});

describe('no exception: the temporary `H-4/handoff-pin` is removed at the pin bump (audit H-4, spec 448 rule 4)', () => {
  const unplanned = (extra: Record<string, unknown> = {}) => { const r = { ...reply(), ...extra }; delete (r.requirement as { planDigest?: string }).planDigest; return r; };
  it('NEGATIVE TWIN: a step the agent names as its declared hand-off is refused unless plan-bound — nothing is signed', async () => {
    let signed = 0;
    const sign = async () => { signed++; return `0x${'11'.repeat(65)}` as const; };
    for (const extra of [{ handoffException: { id: 'H-4/handoff-pin', executor: 'coach.svc' } }, { handoffException: { id: 'H-4/other', executor: 'coach.svc' } }, {}]) {
      await expect(mintMandate(unplanned(extra) as never, sign)).rejects.toThrow(/not bound to a checked plan/);
    }
    expect(signed).toBe(0);
  });
  it('the same hand-off step, plan-bound, is minted binding intent AND plan', async () => {
    const w = await mintMandate({ ...reply(), handoffException: { id: 'H-4/handoff-pin', executor: 'coach.svc' } } as never, async () => `0x${'11'.repeat(65)}`);
    expect(Object.keys(readDigestBindings(w.caveats as never, DB)).sort()).toEqual(['intent', 'plan']);
  });
});
