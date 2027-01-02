// Spec 445 §4, §5.2 check 9 — what an Allow agreed to, and "asks for nothing more".
import { describe, expect, it } from 'vitest';
import { encodeTimestampTerms } from '@agenticprimitives/delegation';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addedLines, consentLinesFor, covers, mintsPaymentAtSignIn, selfVaultLine, selfVaultScopeFor, termsDigest, termsFor, wireValidUntil, withSelfVaultConsent } from './consent-terms';
import type { RelyingApp } from '../whitelabel/schema';

const SITE = '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0' as const;
const ASK = '0xb77a627a4ad23af518f9626186F7bE4D2cC4BFf1' as const;
const app = (over: Partial<RelyingApp> = {}): RelyingApp => ({
  client_id: 'reader', name: 'Reader', redirect_uris: ['https://reader.test/'], allowed_scopes: ['openid', 'profile'],
  allowed_delegation_templates: ['site-login', 'ask-as-me'], delegate: SITE, ask_delegate: ASK, ask_with_login: true,
  read_grant: { resources: ['vault:impact-profile'] }, libraryFolders: ['seed-bible'], ...over,
} as RelyingApp);

describe('termsFor', () => {
  it('reads what a sign-in asks for from the registry', () => {
    const t = termsFor(app(), 'site-login');
    expect(t).toMatchObject({ clientId: 'reader', ask: true, claims: { name: true, email: false }, readGrant: ['vault:impact-profile'], selfVault: null });
    expect(t.delegates).toEqual({ site: SITE.toLowerCase(), ask: ASK.toLowerCase() });
  });
  it('names the ask key as the main wire under ask-as-me', () => {
    expect(termsFor(app(), 'ask-as-me').delegates).toEqual({ site: ASK.toLowerCase() });
  });
});

describe('covers', () => {
  const stored = termsFor(app(), 'site-login');
  it('covers the same ask', () => expect(covers(stored, termsFor(app(), 'site-login'))).toBe(true));
  it('covers an app asking for less', () => {
    expect(covers(stored, termsFor(app({ allowed_scopes: ['openid'], ask_with_login: false, read_grant: undefined, libraryFolders: [] }), 'site-login'))).toBe(true);
  });
  const wider: Array<[string, Partial<RelyingApp>]> = [
    ['a new site key', { delegate: '0x1111111111111111111111111111111111111111' }],
    ['a new ask key', { ask_delegate: '0x2222222222222222222222222222222222222222' }],
    ['the email claim', { idTokenClaims: ['email'] } as Partial<RelyingApp>],
    ['a wider read grant', { read_grant: { resources: ['vault:impact-profile', 'vault:contacts'] } }],
    ['a new library folder', { libraryFolders: ['seed-bible', 'publishing'] }],
    ['a vault grant', { self_vault_grant: { server: 'demo-mcp', resources: ['vault:x'], ops: ['read'] } }],
  ];
  for (const [what, over] of wider) it(`does not cover ${what}`, () => expect(covers(stored, termsFor(app(over), 'site-login'))).toBe(false));
  it('does not cover the name claim, an ask wire, or a wider vault grant, when they were not agreed', () => {
    const none = termsFor(app({ allowed_scopes: ['openid'], ask_with_login: false, self_vault_grant: { server: 'm', resources: ['a'], ops: ['read'] } }), 'site-login');
    expect(covers(none, termsFor(app({ ask_with_login: false, self_vault_grant: { server: 'm', resources: ['a'], ops: ['read'] } }), 'site-login'))).toBe(false);
    expect(covers(none, termsFor(app({ allowed_scopes: ['openid'], self_vault_grant: { server: 'm', resources: ['a'], ops: ['read'] } }), 'site-login'))).toBe(false);
    expect(covers(none, termsFor(app({ allowed_scopes: ['openid'], ask_with_login: false, self_vault_grant: { server: 'm', resources: ['a'], ops: ['read', 'write'] } }), 'site-login'))).toBe(false);
  });
  it('does not carry one template to another, or one client to another', () => {
    expect(covers(stored, termsFor(app(), 'ask-as-me'))).toBe(false);
    expect(covers(stored, termsFor(app({ client_id: 'other' }), 'site-login'))).toBe(false);
  });
});

describe('the digest', () => {
  it('does not depend on field order', () => {
    const t = termsFor(app(), 'site-login');
    const shuffled = Object.fromEntries(Object.entries(t).reverse()) as typeof t;
    expect(termsDigest(shuffled)).toBe(termsDigest(t));
    expect(termsDigest({ ...t, ask: false })).not.toBe(termsDigest(t));
  });
});

describe('the sheet draws from the terms', () => {
  const base = { canDo: ['Know who you are'], cannotDo: ['Move your funds'] };
  it('says each thing the terms add, once', () => {
    const lines = consentLinesFor(base, termsFor(app(), 'site-login'));
    expect(lines.canDo[0]).toBe('Know who you are');
    expect(lines.canDo.join(' ')).toMatch(/name you go by/);
    expect(lines.canDo.join(' ')).toMatch(/Ask your agent/);
    expect(lines.canDo.join(' ')).toMatch(/Read your profile/);
    expect(consentLinesFor(lines, termsFor(app(), 'site-login')).canDo).toEqual(lines.canDo);
  });
  it('marks only what is new', () => {
    const was = termsFor(app({ read_grant: undefined }), 'site-login');
    expect(addedLines(base, was, termsFor(app(), 'site-login'))).toEqual(['Read your profile']);
  });
});

describe('a wire\'s expiry', () => {
  const ENF = '0x00000000000000000000000000000000000000aa';
  it('reads validUntil from the encoder\'s own bytes', () => {
    const wire = { caveats: [{ enforcer: ENF, terms: encodeTimestampTerms(1_700_000_000, 1_800_000_000) }] };
    expect(wireValidUntil(wire, ENF)).toBe(1_800_000_000_000);
  });
  it('is null with no timestamp caveat, and over at once when the terms cannot be read', () => {
    expect(wireValidUntil({ caveats: [] }, ENF)).toBeNull();
    expect(wireValidUntil({ caveats: [{ enforcer: ENF, terms: '0xdead' }] }, ENF)).toBe(0);
  });
});

describe('money', () => {
  it('a client that mints a payment leg at sign-in is never remembered', () => {
    expect(mintsPaymentAtSignIn(app())).toBe(false);
    expect(mintsPaymentAtSignIn(app({ paymentConfig: {} as never }))).toBe(true);
  });
});

describe('a vault grant the app itself holds', () => {
  const grant = (delegate?: string) => ({ allowed_scopes: ['openid'], ask_with_login: false, self_vault_grant: { server: 'm', resources: ['a'], ops: ['read', 'write'] as ('read' | 'write')[], ...(delegate ? { delegate } : {}) } });
  const key = '0x1118623077cca9a36591e7c2fa3ac6cd8ed3aa91';
  it('is said on the sheet, and an earlier Allow for a grant the person held does not cover it', () => {
    const now = termsFor(app(grant(key)), 'site-login'), before = termsFor(app(grant()), 'site-login');
    expect(covers(before, now)).toBe(false);
    expect(covers(now, now)).toBe(true);
    expect(consentLinesFor({ canDo: [], cannotDo: [] }, now).canDo.join()).toMatch(/your own vault/);
    expect(consentLinesFor({ canDo: [], cannotDo: [] }, before).canDo.join()).not.toMatch(/vault/);
  });
});

describe('the own-vault line: one wording, shown wherever the grant is minted', () => {
  const key = '0x1118623077cca9a36591e7c2fa3ac6cd8ed3aa91';
  const held = (ops: ('read' | 'write' | 'delete')[], extra: object = {}) => app({ allowed_scopes: ['openid'], ask_with_login: false, self_vault_grant: { server: 'm', resources: ['vault:teams.rider'], ops, delegate: key, ...extra } });
  const base = { canDo: ['Sign you in'], cannotDo: [] };
  it('says what the key may do, by its ops', () => {
    expect(selfVaultLine(termsFor(held(['read', 'write', 'delete']), 'site-login').selfVault)).toBe('Read, save and remove the records this app keeps in your own vault, and nothing else there');
    expect(selfVaultLine(termsFor(held(['read', 'write']), 'site-login').selfVault)).toBe('Read and save the records this app keeps in your own vault, and nothing else there');
    expect(selfVaultLine(termsFor(held(['read']), 'site-login').selfVault)).toBe('Read the records this app keeps in your own vault, and nothing else there');
  });
  it('names what the records are when the client registered it, in plain words only', () => {
    expect(selfVaultLine(termsFor(held(['read', 'write', 'delete'], { about: 'rider' }), 'site-login').selfVault)).toBe('Read, save and remove the rider records this app keeps in your own vault, and nothing else there');
    for (const about of ['<b>rider</b>', 'Rider', 'rider. Also your money', 'x'.repeat(80), '']) expect(selfVaultLine(termsFor(held(['read']), 'site-login').selfVault)).toBe(selfVaultLine(termsFor(held(['read'], { about }), 'site-login').selfVault));
    // wording only: naming the records is not asking for more
    expect(covers(termsFor(held(['read']), 'site-login'), termsFor(held(['read'], { about: 'rider' }), 'site-login'))).toBe(true);
  });
  it('is the same line on a sheet drawn from stored terms and on one that is not', () => {
    const client = held(['read', 'write', 'delete'], { about: 'rider' });
    const fromTerms = consentLinesFor(base, termsFor(client, 'site-login')).canDo, added = withSelfVaultConsent(base, client, 'site-login').canDo;
    expect(added.at(-1)).toBe(fromTerms.at(-1));
    expect(added.at(-1)).toMatch(/rider records/);
    expect(withSelfVaultConsent({ ...base, canDo: fromTerms }, client, 'site-login').canDo).toEqual(fromTerms); // never twice
  });
  it('mints the grant only in the ceremony whose sheet shows the line', () => {
    const client = held(['read', 'write', 'delete']);
    expect(selfVaultScopeFor(client, 'site-login')).toBe(client.self_vault_grant);
    expect(withSelfVaultConsent(base, client, 'site-login').canDo).toHaveLength(2);
    for (const template of ['ask-as-me', 'org-create', 'workspace-create', 'workspace-member-invite', 'x402-pay', 'service-agent-wire', '', undefined, null]) {
      expect(selfVaultScopeFor(client, template)).toBeUndefined();
      expect(withSelfVaultConsent(base, client, template)).toBe(base);
    }
    expect(selfVaultScopeFor(app(), 'site-login')).toBeUndefined();
    expect(selfVaultScopeFor(undefined, 'site-login')).toBeUndefined();
  });
  it('a grant the person holds themselves has no line, and is still theirs to mint', () => {
    const own = app({ self_vault_grant: { server: 'm', resources: ['vault:x'], ops: ['read', 'write'] } });
    expect(selfVaultScopeFor(own, 'site-login')).toBe(own.self_vault_grant);
    expect(withSelfVaultConsent(base, own, 'site-login')).toBe(base);
  });
  it('every sheet that mints it takes both the grant and the line from here, and reuses it on a repeat sign-in', () => {
    for (const file of ['RecognizedEnroll.tsx', 'GoogleEnrollResume.tsx', 'OnboardingJourney.tsx']) {
      const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../components/onboarding', file), 'utf8');
      expect(source, file).not.toMatch(/\.self_vault_grant/);
      expect(source, file).toMatch(/selfVaultScope = selfVaultScopeFor\(/);
      expect(source, file).toMatch(/withSelfVaultConsent\(/);
      expect(source, file).toMatch(/reuseWithSelfVault: reusesStandingGrantWithSelfVault\(/);
      expect(source.match(/givePermission\([^)]*selfVaultScope\)/g), file).toBeNull(); // never without the reuse flag
    }
  });
});
