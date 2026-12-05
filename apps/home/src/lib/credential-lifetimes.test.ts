// AIMS M4 gate (spec 450 §8.1) — every credential class the Home mints, built with its REAL builder, carries a bound no
// longer than its row in `@ap-home/shared/credential-lifetimes`; a builder that is in no row fails. And the two classes
// shortened to 90 d (the self-vault grant, the person's sign-in site grant) are RENEWED before they lapse, by the paths
// that already existed: the connect ceremony's cache reuse window, and the Studio's re-mint of an expired grant.
// Stand-ins: the signature (a constant — a lifetime is not a signature property), localStorage, the Studio's store
// (served by the server's own expiry rule, `validUntilOf`).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { decodeTimestampTerms, evaluateCaveats } from '@agenticprimitives/delegation';
import type { Address, Hex } from '@agenticprimitives/types';
import { CREDENTIAL_LIFETIMES, NOT_A_LIFETIME_BUILDER, judgeLifetime } from '@ap-home/shared/credential-lifetimes';
import { buildTreasuryScope } from '@agenticprimitives/treasury-service-agent';
import { scopeToHostCaveats } from './connect-treasury';
import { CONTRACTS } from './chain';
import * as del from './delegation';
import { loadStandingGrantWithSelfVault, saveStandingGrantWithSelfVault } from './grant-cache';
import { ensureStudioSelfGrant, STUDIO_VAULT_SCOPE } from './studio-self-grant';
import { validUntilOf } from '../../server/connect/self-grant';

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
const P = A(0xa11ce), Q = A(0xb0b), S = A(0x5e55), SERVER = 'demo-mcp';
const sign = async () => `0x${'11'.repeat(65)}` as Hex;
const D = 86_400;

const boundOf = (d: { caveats: ReadonlyArray<{ enforcer: string; terms: string }> }): number => {
  const ts = d.caveats.find((c) => c.enforcer.toLowerCase() === CONTRACTS.timestampEnforcer.toLowerCase());
  if (!ts) throw new Error('no timestamp caveat — an unbounded credential');
  return Number(decodeTimestampTerms(ts.terms as Hex).validUntil) - Math.floor(Date.now() / 1000);
};
const scope = [{ server: SERVER, resources: ['vault:x'], ops: ['read' as const] }];

type Minted = { caveats: ReadonlyArray<{ enforcer: string; terms: string }> };
function checkBound(cls: string, minted: Minted) {
  const verdict = judgeLifetime(cls, boundOf(minted));
  expect(verdict, JSON.stringify(verdict)).toEqual({ ok: true });
  const ts = minted.caveats.find(c => c.enforcer.toLowerCase() === CONTRACTS.timestampEnforcer.toLowerCase())!;
  const { validUntil } = decodeTimestampTerms(ts.terms as Hex);
  const judge = (timestamp: number) => evaluateCaveats([{ enforcer: ts.enforcer as Address, terms: ts.terms as Hex, args: '0x' }],
    { timestamp }, { delegationManager: CONTRACTS.delegationManager, timestamp: CONTRACTS.timestampEnforcer,
      value: CONTRACTS.valueEnforcer, allowedTargets: CONTRACTS.allowedTargetsEnforcer, allowedMethods: CONTRACTS.allowedMethodsEnforcer })[0];
  expect(judge(Number(validUntil)).allowed).toBe(true);
  expect(judge(Number(validUntil) + 1)).toMatchObject({ allowed: false, reason: 'after validUntil' });
}

/** Test every public lifetime-bearing builder at its default or with its ceremony's explicit window. */
const RECIPES: Record<string, { cls: string; mint: () => Promise<Minted> | Minted }> = {
  issueAskAsMeDelegation: { cls: 'ask-as-me-wire', mint: () => del.issueAskAsMeDelegation(P, Q, sign) },
  issueSiteDelegation: { cls: 'site-grant-structural', mint: () => del.issueSiteDelegation(P, Q, sign) },
  buildApprovedSiteDelegation: { cls: 'site-grant-structural', mint: () => del.buildApprovedSiteDelegation(P, Q).delegation },
  issueScopedDelegation: { cls: 'scoped-host-grant', mint: () => {
    const now = Math.floor(Date.now() / 1000);
    const treasury = buildTreasuryScope({ allowedSkillIds: ['treasury.account.read'], allowedTargets: [Q], networks: ['eip155:34348'], notBefore: now, notAfter: now + 365 * D });
    return del.issueScopedDelegation(P, Q, scopeToHostCaveats(treasury, CONTRACTS).caveats, sign);
  } },
  issueVaultRecordScopeDelegation: { cls: 'vault-record-scope-grant', mint: () => del.issueVaultRecordScopeDelegation(P, Q, scope, sign) },
  buildVaultKeyAuthorization: { cls: 'vault-key-authorization', mint: () => del.buildVaultKeyAuthorization(P, {
    vaultId: 'demo', kmsKeyRef: 'fixture', serverKey: Q, allowedResources: ['vault:x'], classificationCeiling: 'private', ops: ['read'],
  }).delegation },
  issueInboxDeliveryDelegation: { cls: 'inbox-delivery-grant', mint: () => del.issueInboxDeliveryDelegation(P, Q, SERVER, sign) },
  buildApprovedInboxDeliveryDelegation: { cls: 'inbox-delivery-grant', mint: () => del.buildApprovedInboxDeliveryDelegation(P, Q, SERVER).delegation },
  issueInteractionsDelegation: { cls: 'interactions-grant', mint: () => del.issueInteractionsDelegation(P, Q, SERVER, sign) },
  buildApprovedInteractionsDelegation: { cls: 'interactions-grant', mint: () => del.buildApprovedInteractionsDelegation(P, Q, SERVER).delegation },
  buildInteractionsGrantForScript: { cls: 'interactions-grant', mint: async () => (await del.buildInteractionsGrantForScript(P, sign, async () => ({ ok: true, address: S }))).grant },
  issueOrganizationResourceAccessDelegation: { cls: 'org-resource-access-grant', mint: () => del.issueOrganizationResourceAccessDelegation(P, Q, SERVER, sign) },
  issueOrganizationLibraryMemberAccessDelegation: { cls: 'org-resource-access-grant', mint: () => del.issueOrganizationLibraryMemberAccessDelegation(P, Q, ['study'], SERVER, sign) },
  issueWorkspaceMembershipAccessDelegation: { cls: 'org-resource-access-grant', mint: () => del.issueWorkspaceMembershipAccessDelegation(P, Q, SERVER, sign) },
  issueLibraryAccessDelegation: { cls: 'org-resource-access-grant', mint: () => del.issueLibraryAccessDelegation(P, Q, SERVER, { folderPath: 'audit' }, sign) },
  issueMemberProfileAccessDelegation: { cls: 'org-resource-access-grant', mint: () => del.issueMemberProfileAccessDelegation(P, Q, SERVER, sign) },
  issueConsultabilityDelegation: { cls: 'consult-grant', mint: () => del.issueConsultabilityDelegation(P, Q, sign) },
  issueOrgConsultRoutingDelegation: { cls: 'consult-grant', mint: () => del.issueOrgConsultRoutingDelegation(P, Q, sign, undefined, [], S) },
  issueServiceLibraryReadWire: { cls: 'consult-grant', mint: () => del.issueServiceLibraryReadWire(P, Q, S, sign) },
  issueArchetypeDispatchDelegation: { cls: 'archetype-dispatch-grant', mint: () => del.issueArchetypeDispatchDelegation(P, Q, ['reader'], sign) },
  issueServiceAgentWireDelegation: { cls: 'service-agent-wire', mint: () => del.issueServiceAgentWireDelegation(P, Q, ['library.public.read'], sign) },
  issueServicePeerSessionDelegation: { cls: 'service-agent-wire', mint: () => del.issueServicePeerSessionDelegation(P, Q, S, sign) },
  issueAgentSigningWire: { cls: 'service-agent-wire', mint: () => del.issueAgentSigningWire(P, Q, [del.a2aSkillSelector('library.public.read')], sign, 90 * D, [S]) },
  issueOperationalIntentDelegation: { cls: 'operational-intent-grant', mint: () => del.issueOperationalIntentDelegation(P, Q, sign) },
  buildApprovedOperationalIntentDelegation: { cls: 'operational-intent-grant', mint: () => del.buildApprovedOperationalIntentDelegation(P, Q).delegation },
  buildApprovedOrgReadDelegation: { cls: 'org-read-grant', mint: () => del.buildApprovedOrgReadDelegation(P, Q, { server: SERVER, resources: ['vault:x'] }).delegation },
  issueOrgReadDelegation: { cls: 'org-read-grant', mint: () => del.issueOrgReadDelegation(P, Q, { server: SERVER, resources: ['vault:x'] }, sign) },
  buildApprovedWorkspaceOperatingDelegation: { cls: 'workspace-operating-grant', mint: () => del.buildApprovedWorkspaceOperatingDelegation(P, Q, scope).delegation },
  issueWorkspaceOperatingDelegation: { cls: 'workspace-operating-grant', mint: () => del.issueWorkspaceOperatingDelegation(P, Q, scope, sign) },
  buildApprovedSelfVaultGrant: { cls: 'self-vault-grant', mint: () => del.buildApprovedSelfVaultGrant(P, STUDIO_VAULT_SCOPE).delegation },
  issueSelfVaultGrant: { cls: 'self-vault-grant', mint: () => del.issueSelfVaultGrant(P, STUDIO_VAULT_SCOPE, sign) },
  issuePaymentDelegation: { cls: 'payment-mandate', mint: () => del.issuePaymentDelegation(P, Q, S, sign, {
    asset: A(0xac), maxAmountPerCharge: 1n, maxAggregate: 10n,
  }) },
  issueSessionDelegation: { cls: 'person-session-leaf', mint: () => del.issueSessionDelegation(P, Q, sign, [S]) },
  buildApprovedSessionDelegation: { cls: 'person-session-leaf', mint: () => del.buildApprovedSessionDelegation(P, Q, [S]).delegation },
};

const exportedBuilders = (): string[] => {
  const src = readFileSync(new URL('./delegation.ts', import.meta.url), 'utf8');
  return [...src.matchAll(/^export (?:async )?function (\w+)/gm)].map((m) => m[1]!).filter((n) => !NOT_A_LIFETIME_BUILDER.has(n));
};

describe('M4 — every Home credential class is in the lifetime table, and its real builder mints within its bound', () => {
  it('every exported builder of lib/delegation.ts has a class (completeness)', () => {
    const missing = exportedBuilders().filter((n) => !RECIPES[n]);
    expect(missing, 'a builder with no row in the lifetime table').toEqual([]);
    for (const [name, r] of Object.entries(RECIPES)) {
      const cls = CREDENTIAL_LIFETIMES.find((c) => c.id === r.cls);
      expect(cls, `${name} → ${r.cls}`).toBeDefined();
      expect(cls!.homeBuilders ?? [], `${r.cls} names ${name}`).toContain(name);
    }
  });
  it('NEGATIVE TWIN: a builder added without a row is caught', () => {
    const without = { ...RECIPES } as Record<string, unknown>;
    delete without.issueSelfVaultGrant;
    expect(exportedBuilders().filter((n) => !without[n])).toEqual(['issueSelfVaultGrant']);
  });
  it('checks the org session ladder leaf from the real operator builder', async () => {
    const { sessionLeaf } = await del.buildInteractionsGrantForScript(P, sign, async () => ({ ok: true, address: S }), 'org');
    expect(sessionLeaf).toBeDefined();
    checkBound('org-session-leaf-ladder', sessionLeaf!);
  });
  for (const [name, r] of Object.entries(RECIPES)) {
    it(`${name} (${r.cls}) mints within its class's maximum`, async () => {
      checkBound(r.cls, await r.mint());
    });
  }
  it('the two shortened classes are 90 d, within spec 450\'s profile', () => {
    for (const id of ['self-vault-grant', 'person-site-grant']) {
      const c = CREDENTIAL_LIFETIMES.find((x) => x.id === id)!;
      expect(c.maxSeconds).toBe(90 * D);
      expect(c.overProfile).toBeUndefined();
      expect(c.renewal).toBeTruthy();
    }
    expect(del.SELF_VAULT_GRANT_VALIDITY_SECONDS).toBe(90 * D);
    expect(judgeLifetime('person-site-grant', boundOf(del.buildApprovedSiteDelegation(P, Q, del.PERSON_SITE_GRANT_VALIDITY_SECONDS).delegation))).toEqual({ ok: true });
  });
  it('NEGATIVE TWIN: a 365-day self-vault grant built by the real builder fails the gate', () => {
    const v = judgeLifetime('self-vault-grant', boundOf(del.buildApprovedSelfVaultGrant(P, STUDIO_VAULT_SCOPE, 365 * D).delegation));
    expect(v.ok).toBe(false);
  });
  it('NEGATIVE TWIN: a one-year sign-in site grant (the builder default) fails the person-site-grant row', () => {
    expect(judgeLifetime('person-site-grant', boundOf(del.buildApprovedSiteDelegation(P, Q).delegation)).ok).toBe(false);
  });
});

// ── renewal: the shortened classes are re-issued before they lapse ─────────────────────────────────────────────────
class MemoryStorage {
  private m = new Map<string, string>();
  get length() { return this.m.size; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, v); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
}
const T0 = new Date('2026-12-04T00:00:00Z').getTime();
beforeEach(() => { (globalThis as { localStorage?: unknown }).localStorage = new MemoryStorage(); vi.useFakeTimers(); vi.setSystemTime(T0); });
afterEach(() => { vi.useRealTimers(); delete (globalThis as { localStorage?: unknown }).localStorage; vi.unstubAllGlobals(); });

describe('renewal — the connect ceremony hands a relying app a fresh pair before either 90-day grant lapses', () => {
  const selfScope = { server: SERVER, resources: ['vault:gather27:listing'], ops: ['read', 'write'] as ('read' | 'write')[] };
  function connectOnce(validity = del.PERSON_SITE_GRANT_VALIDITY_SECONDS) {
    // What givePermission saves (onboarding.ts): the expiry of the EARLIER grant, read off the wires themselves.
    const site = del.toWire(del.buildApprovedSiteDelegation(P, Q, validity).delegation);
    const self = del.toWire(del.buildApprovedSelfVaultGrant(P, selfScope).delegation);
    saveStandingGrantWithSelfVault(P, Q, selfScope, site, self, Math.min(del.wireExpiresAtMs(site)!, del.wireExpiresAtMs(self)!));
  }
  it('reused while ≥ 30 d remain; at day 61 the cache answers null, so the next connect mints a fresh pair', () => {
    connectOnce();
    vi.setSystemTime(T0 + 59 * D * 1000);
    expect(loadStandingGrantWithSelfVault(P, Q, selfScope)).not.toBeNull();
    vi.setSystemTime(T0 + 61 * D * 1000);
    expect(loadStandingGrantWithSelfVault(P, Q, selfScope)).toBeNull();
  });
  it('NEGATIVE TWIN: a cache entry keyed to a one-year grant is still reused at day 61 (the old behaviour) — so the 61-day refusal comes from the grant\'s own bound', () => {
    connectOnce(365 * D);
    // the self-vault grant is now 90 d, so the pair still dies with it…
    vi.setSystemTime(T0 + 61 * D * 1000);
    expect(loadStandingGrantWithSelfVault(P, Q, selfScope)).toBeNull();
    // …whereas an entry stamped with a separate one-year number (what onboarding.ts did) would be served.
    const site = del.toWire(del.buildApprovedSiteDelegation(P, Q, 365 * D).delegation);
    saveStandingGrantWithSelfVault(P, Q, selfScope, site, site, Date.now() + 365 * D * 1000);
    expect(loadStandingGrantWithSelfVault(P, Q, selfScope)).not.toBeNull();
  });
});

describe('renewal — the Agent Card Studio re-mints a self-vault grant that expired', () => {
  function studioStore() {
    let stored: unknown = null;
    const fetchStub = vi.fn(async (_url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'POST') { stored = (JSON.parse(init.body!) as { grant: unknown }).grant; return new Response(JSON.stringify({ ok: true })); }
      // The server's own read rule (server/connect/self-grant.ts): expiry re-derived from the grant.
      const live = stored && validUntilOf(stored as never) > Math.floor(Date.now() / 1000);
      return new Response(JSON.stringify({ grant: live ? stored : null }));
    });
    vi.stubGlobal('fetch', fetchStub);
    return fetchStub;
  }
  it('day 0 mints (one signature); day 89 reuses; day 91 mints again', async () => {
    studioStore();
    const signHash = vi.fn(sign);
    const g0 = await ensureStudioSelfGrant({ personSA: P, token: 't', signHash });
    expect(signHash).toHaveBeenCalledTimes(1);
    expect(judgeLifetime('self-vault-grant', boundOf(g0))).toEqual({ ok: true });
    vi.setSystemTime(T0 + 89 * D * 1000);
    expect(await ensureStudioSelfGrant({ personSA: P, token: 't', signHash })).toEqual(g0);
    expect(signHash).toHaveBeenCalledTimes(1);
    vi.setSystemTime(T0 + 91 * D * 1000);
    const g1 = await ensureStudioSelfGrant({ personSA: P, token: 't', signHash });
    expect(signHash).toHaveBeenCalledTimes(2);
    expect(g1).not.toEqual(g0);
    expect(boundOf(g1)).toBeGreaterThan(89 * D);
  });
});
