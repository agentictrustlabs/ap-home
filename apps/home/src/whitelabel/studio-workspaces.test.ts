import { expect, it } from 'vitest';
import { studioWorkspaces } from './studio-workspaces';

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
