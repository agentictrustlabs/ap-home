import { describe, expect, it, vi } from 'vitest';
import { hashDelegation, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { CHAIN_ID, CONTRACTS } from './chain';
import { askAsMeCaveats, siteCaveats } from './delegation';
import { reviewTransfer, transferChoices } from './app-grant-transfer';
import type { AppGrant, AppGrantWire } from './app-grants';

const fixture = vi.hoisted(() => ({
  person: '0x1111111111111111111111111111111111111111' as const,
  app: '0x2222222222222222222222222222222222222222' as const,
  shared: '0x3333333333333333333333333333333333333333' as const,
}));
vi.mock('../whitelabel/config', async original => {
  const config = await original<typeof import('../whitelabel/config')>();
  const app = {
    client_id: 'local', name: 'Reader', delegate: fixture.app, redirect_uris: ['https://app.test'],
    allowed_delegation_templates: ['site-login', 'ask-as-me'],
  };
  const shared = { ...app, name: 'Do not attribute', delegate: fixture.shared, client_id: 'shared' };
  return { ...config, whitelabel: { ...config.whitelabel, relyingApps: [app, shared, { ...shared, client_id: 'also' }] } };
});

function row(template = 'site-login', seconds = 600, shared = false) {
  const until = Math.floor(Date.now() / 1000) + seconds;
  const delegate = shared ? fixture.shared : fixture.app;
  const delegation = {
    delegator: fixture.person, delegate, authority: ROOT_AUTHORITY, signature: '0xdeadbeef' as const, salt: '1',
    caveats: template === 'site-login' ? siteCaveats(until) : askAsMeCaveats(until, fixture.person),
  };
  const ref = hashDelegation({ ...delegation, salt: 1n }, CHAIN_ID, CONTRACTS.delegationManager);
  return {
    clientId: shared ? 'shared' : 'local', appName: 'Private row label', delegate, issuedAt: 1,
    validUntil: until * 1000, delegation, ref, template,
  } satisfies AppGrant;
}

describe('Connected transfer inventory', () => {
  it('keeps both choices for one app, counts duplicates once and separates excluded parts', () => {
    const login = row(), ask = row('ask-as-me');
    const act: AppGrantWire = {
      v: 1, template: 'act-as-me', capability: 'private action', wire: login.delegation, ref: '0x04',
      validUntil: null, requirement: { type: 'private type', actions: ['private action'], validUntil: 1 },
    };
    const original: AppGrant = {
      ...login, askDelegation: ask.delegation, ask: { ref: ask.ref, validUntil: ask.validUntil },
      selfVaultGrant: login.delegation, vault: { ref: '0x02', validUntil: null },
      wires: [act, { ...act, ref: '0x05' }],
      superseded: [{ kind: 'site', ref: '0x03', validUntil: null, wire: login.delegation }],
    };
    const before = structuredClone(original);
    const review = reviewTransfer(fixture.person, [original, login]);
    expect(review.choices.map(p => p.restore.ref)).toEqual([login.ref, ask.ref]);
    expect(transferChoices(fixture.person, [original])).toEqual(review.choices);
    expect(review).toMatchObject({
      alternatives: ['Reader'], duplicates: 1, incomplete: false, excludedCount: 4, freshCount: 3,
      excluded: [
        { label: 'Reader', part: 'vault', reason: 'unsupported', count: 1 },
        { label: 'Reader', part: 'act', reason: 'unsupported', count: 2 },
        { label: 'Reader', part: 'older', reason: 'older', count: 1 },
      ],
    });
    expect(JSON.stringify(review.excluded)).not.toMatch(/private|deadbeef|0x|delegation|requirement/i);
    expect(original).toEqual(before);
  });

  it('keeps expired, missing, unsupported and unverified records out of the transfer', () => {
    const login = row();
    const review = reviewTransfer(fixture.person, [
      row('site-login', -20), { ...login, ref: null },
      { ...login, clientId: 'private unknown' }, { ...login, template: 'act-as-me' },
      { ...login, template: 'private template', ask: { ref: null, validUntil: null }, vault: { ref: null, validUntil: null } },
    ]);
    expect(review.choices).toEqual([]);
    expect(review.excluded.map(e => [e.part, e.reason])).toEqual([
      ['login', 'expired'], ['login', 'missing'], ['login', 'unverified'], ['assistant', 'unsupported'],
      ['other', 'unsupported'], ['ask', 'missing'], ['vault', 'missing'],
    ]);
    expect(review.excludedCount).toBe(7);
    expect(review.freshCount).toBe(3);
    expect(JSON.stringify(review)).not.toMatch(/private|deadbeef|0x/i);
  });

  it('reports missing permissions mentioned by consent without recreating them', () => {
    const login = row();
    const review = reviewTransfer(fixture.person, [{
      ...login,
      terms: {
        v: 1, clientId: login.clientId, template: login.template, delegates: { site: fixture.app },
        claims: { name: false, email: false }, ask: true, readGrant: [], libraryFolders: [],
        selfVault: { server: 'private server', resources: ['private resource'], ops: ['read'] },
      },
    }]);
    expect(review.choices.map(p => p.restore.ref)).toEqual([login.ref]);
    expect(review.excluded).toMatchObject([{ part: 'ask', reason: 'missing' }, { part: 'vault', reason: 'missing' }]);
    expect(review.freshCount).toBe(0);
    expect(JSON.stringify(review)).not.toMatch(/private|selfVault|claims/i);
  });

  it('keeps a shared site anonymous even in exclusions and retains the incomplete flag', () => {
    const shared = row('site-login', 600, true);
    const review = reviewTransfer(fixture.person, [{ ...shared, selfVaultGrant: shared.delegation }], true);
    expect(review.choices[0]?.client.shared).toBe(true);
    expect(review.excluded).toEqual([{ label: 'Entry 1', part: 'vault', reason: 'missing', count: 1 }]);
    expect(review.incomplete).toBe(true);
    expect(JSON.stringify(review)).not.toMatch(/Do not attribute|Private row label/);
    expect(reviewTransfer(fixture.person, [], true)).toMatchObject({ incomplete: true, excludedCount: 0, choices: [] });
    expect(reviewTransfer(fixture.person, [])).toMatchObject({ incomplete: false, excludedCount: 0, choices: [] });
  });
});
