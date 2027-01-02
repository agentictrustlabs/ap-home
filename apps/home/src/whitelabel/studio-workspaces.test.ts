import { expect, it } from 'vitest';
import { studioWorkspaces } from './studio-workspaces';
import { sharesProfileName } from '../lib/new-member';
import { consentLinesFor, covers, termsFor } from '../lib/consent-terms';
import { checkRules } from '../../server/oidc/remembered';

const client = { name:'fr-pilot', delegate:'0x' + '1'.repeat(40) };
const profile = { home:'https://home.example', estate:'fr-estate-10', chain:3432073, clients:[client] };
const read = (data: object) => studioWorkspaces(JSON.stringify(data), profile.home, 'fr-estate-10-runtime.operator.workers.dev', '3432073', []);
it('leaves all other estates unchanged', () => expect(studioWorkspaces(undefined,'','','',[])).toEqual([]));
it('derives exact origins, a unique audience and only the required templates', () => {
  expect(read(profile)).toEqual([{ client_id:'ws-fr-estate-10-fr-pilot', ...client,
    serviceAgentConfig:{a2aBase:'https://fr-pilot-a2a-fr-estate-10.operator.workers.dev'},
    redirect_uris:['https://fr-pilot-web-fr-estate-10.operator.workers.dev/', 'http://127.0.0.1:8794/'],
    home_api_bearer:['related-orgs'], allowed_scopes:['openid','agent'],
    allowed_delegation_templates:['site-login','workspace-create','org-create','service-agent-wire'] }]);
});
it.each([{ home:'https://other.example' }, { estate:'other' }, { chain:1 }, { clients:[client,client] },
  { clients:[{...client,name:'a.example'}] }, {clients:[{...client,delegate:'0x'+'0'.repeat(40)}]},
  { clients:[{...client,redirect_uris:['https://outside.example']}] },
  { clients:[{...client,allowed_scopes:['all']}] }])('refuses scope drift %#', patch => {
  expect(()=>read({...profile,...patch})).toThrow(/registration/);
});
it('a workspace may also answer at a host of its own, listed first', () => {
  const [app] = read({ ...profile, clients:[{ ...client, site:'teams.example' }] });
  expect(app.redirect_uris).toEqual(['https://teams.example/', 'https://fr-pilot-web-fr-estate-10.operator.workers.dev/', 'http://127.0.0.1:8794/']);
  expect(app).not.toHaveProperty('site');
});
it.each(['https://teams.example', 'teams.example/x', 'teams.example:8443', 'home.example', 'x.workers.dev', 'Teams.Example', 'localhost'])('refuses the site %s', site => {
  expect(()=>read({ ...profile, clients:[{ ...client, site }] })).toThrow(/registration/);
});
it('refuses one site for two workspaces', () => {
  expect(()=>read({ ...profile, clients:[{ ...client, site:'teams.example' }, { name:'second', delegate:'0x' + '2'.repeat(40), site:'teams.example' }] })).toThrow(/registration/);
});
it('a workspace that names its domain is granted that record family, and only that, by organizations created from its page', () => {
  const [app] = read({ ...profile, clients:[{ ...client, domain:'rideteam' }] });
  expect(app.org_read_grant).toEqual({ delegate: client.delegate, server:'demo-mcp', resources:['vault:rideteam.*'], ops:['read','write','delete'] });
  expect(read(profile)[0]).not.toHaveProperty('org_read_grant');
});
it.each(['ride-team', 'Ride', 'ab', 'vault:*', '*'])('refuses the domain %s', domain => {
  expect(()=>read({ ...profile, clients:[{ ...client, domain }] })).toThrow(/registration/);
});
it('a workspace that lists person records is granted exactly those types in each person’s own vault, under its own key', () => {
  const [app] = read({ ...profile, clients:[{ ...client, domain:'rideteam', personRecords:['rider', 'story'] }] });
  expect(app.self_vault_grant).toEqual({ server:'demo-mcp', resources:['vault:rideteam.rider', 'vault:rideteam.story'], ops:['read','write','delete'], delegate: client.delegate, about:'rider, story' });
  expect(app.standingGrant).toBe('with-self-vault');
  expect(app).not.toHaveProperty('personRecords');
});
it('person records are opt-in: a workspace that lists none registers exactly as before', () => {
  for (const entry of [client, { ...client, domain:'rideteam' }, { ...client, domain:'rideteam', site:'teams.example' }]) {
    const [app] = read({ ...profile, clients:[entry] });
    expect(app).not.toHaveProperty('self_vault_grant');
    expect(app).not.toHaveProperty('standingGrant');
  }
  const [withDomain] = read({ ...profile, clients:[{ ...client, domain:'rideteam' }] });
  const [opted] = read({ ...profile, clients:[{ ...client, domain:'rideteam', personRecords:['rider'] }] });
  const { self_vault_grant, standingGrant, ...rest } = opted;
  expect(rest).toEqual(withDomain);
});
it.each([[], ['*'], ['rider.*'], ['Rider'], ['ab'], ['rider', 'rider'], 'rider', Array(9).fill(0).map((_, i) => 'rider' + 'abcdefghi'[i])])('refuses the person records %j', personRecords => {
  expect(()=>read({ ...profile, clients:[{ ...client, domain:'rideteam', personRecords }] })).toThrow(/registration/);
});
it('refuses person records without a domain', () => {
  expect(()=>read({ ...profile, clients:[{ ...client, personRecords:['rider'] }] })).toThrow(/registration/);
});

const NAME_LINE = 'See the name you go by, so it can show you to other people by name';
it('a workspace that asks for the profile name is registered for it, in every shape an entry may have', () => {
  for (const entry of [client, { ...client, site:'teams.example' }, { ...client, domain:'rideteam' }, { ...client, domain:'rideteam', site:'teams.example' },
    { ...client, domain:'rideteam', personRecords:['rider'] }, { ...client, domain:'rideteam', personRecords:['rider'], site:'teams.example' }]) {
    const [plain] = read({ ...profile, clients:[entry] }), [named] = read({ ...profile, clients:[{ ...entry, profileName:true }] });
    expect(plain.allowed_scopes).toEqual(['openid', 'agent']);
    expect(sharesProfileName(plain)).toBe(false);
    expect(named.allowed_scopes).toEqual(['openid', 'agent', 'profile']);
    expect(sharesProfileName(named)).toBe(true);
    expect(named).not.toHaveProperty('profileName');
    expect({ ...named, allowed_scopes: plain.allowed_scopes }).toEqual(plain); // and nothing else about it changes
  }
});
it.each([false, 'true', 1, null, ['profile']])('refuses profileName %j', profileName => {
  expect(()=>read({ ...profile, clients:[{ ...client, profileName }] })).toThrow(/registration/);
});
it('the plain sign-in sheet says the name is shared, and an earlier Allow without it does not cover it', () => {
  const [plain] = read({ ...profile, clients:[{ ...client, domain:'rideteam', personRecords:['rider'] }] });
  const [named] = read({ ...profile, clients:[{ ...client, domain:'rideteam', personRecords:['rider'], profileName:true }] });
  const before = termsFor(plain, 'site-login'), now = termsFor(named, 'site-login');
  expect(before.claims.name).toBe(false);
  expect(now.claims.name).toBe(true);
  expect(consentLinesFor({ canDo:[], cannotDo:[] }, now).canDo).toContain(NAME_LINE);
  expect(consentLinesFor({ canDo:[], cannotDo:[] }, before).canDo).not.toContain(NAME_LINE);
  expect(covers(before, now)).toBe(false);
  expect(covers(now, now)).toBe(true);
  // The remembered path: an Allow from before the name was asked for is not enough, and a name the page could not read is not guessed.
  const person = '0x' + 'a'.repeat(40), origin = 'https://teams.example';
  const ask = { client: named, template:'site-login', person, pagePerson: person, redirectOrigin: origin };
  const row = (terms: typeof now) => ({ clientId: named.client_id, template:'site-login', terms, origins:[origin] }) as never;
  expect(checkRules({ ...ask, row: row(before), profileName:'Sam Rider' })).toBe('terms_widened');
  expect(checkRules({ ...ask, row: row(now) })).toBe('claims_need_session');
  expect(checkRules({ ...ask, row: row(now), profileName:'' })).toBeNull(); // read, and there is no name: signs in without one
  expect(checkRules({ ...ask, row: row(now), profileName:'Sam Rider' })).toBeNull();
});
