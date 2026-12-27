import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { declaredReleaseBindings, releaseBindingsMissing, stageReleaseBindings } from './release-bindings.mts';
import { releaseBindingFindings, wranglerServices, wranglerVars } from '../estate-shape.mts';
import { checkHomeBuildInputs, homeBuildInputs, homeConfig } from './cloudflare-home.mts';
import { sections, stampEnvBlock } from './env-blocks.mts';

const toml = '[env.hope]\nname = "hope-runtime"\n\n[env.hope.vars]\nESTATE_ID = "hope"\nFEDERATED_PROTECTED_NAMING = "true"\n\n' +
  '[[env.hope.services]]\nbinding = "MCP"\nservice = "hope-vault"\n\n' +
  '[env.blue]\nname = "blue-runtime"\n\n[env.blue.vars]\nESTATE_ID = "blue"\n';
const profile = JSON.stringify({ audience: '0x' + '9'.repeat(40), profiles: { EmailVerified: { issuer: 'did:web:example' } } });
const decl = { id: 'hope', homeHost: 'home.hope.example', homeProvider: 'cloudflare' as const,
  releaseBindings: { runtime: { vars: { FEDERATED_CREDENTIALS_PROFILE: profile, FEDERATED_HOME_ORIGIN: 'https://home.hope.example', FEDERATED_PROTECTED_NAMING: 'false' },
    services: { FEDERATED_HOLDER: 'hope-email-holder', FEDERATED_ISSUERS: 'federation-email-split', HOLDER_HOME_AUTH: 'hope-home' } },
    home: { vars: { FEDERATED_PROTECTED_NAMING: 'false' } } } };

test('the declared release bindings are written into this estate’s runtime block once, and only there', () => {
  const want = declaredReleaseBindings(decl);
  assert.deepEqual(releaseBindingsMissing(toml, 'hope', want).sort(), ['FEDERATED_CREDENTIALS_PROFILE', 'FEDERATED_HOLDER', 'FEDERATED_HOME_ORIGIN', 'FEDERATED_ISSUERS', 'FEDERATED_PROTECTED_NAMING', 'HOLDER_HOME_AUTH']);
  const staged = stageReleaseBindings(toml, 'hope', want);
  assert.deepEqual(releaseBindingsMissing(staged, 'hope', want), []);
  assert.equal(stageReleaseBindings(staged, 'hope', want), staged);
  // The declaration decides a variable: the block's other value is replaced, never duplicated.
  assert.equal(staged.match(/^FEDERATED_PROTECTED_NAMING = /gm)?.length, 1);
  assert.match(staged, /^FEDERATED_PROTECTED_NAMING = "false"$/m);
  // A JSON value is one TOML literal string, read back exactly.
  assert.match(staged, new RegExp("^FEDERATED_CREDENTIALS_PROFILE = '\\{", 'm'));
  // Every staged section stays inside this estate's block: the other estate's block is byte for byte the same.
  assert.equal(staged.slice(staged.indexOf('[env.blue]'), staged.indexOf('[[env.hope.services]]\nbinding = "FEDERATED_HOLDER"')), toml.slice(toml.indexOf('[env.blue]')).trimEnd() + '\n\n');
  assert.equal(sections(staged).filter((s) => s.name.startsWith('env.blue')).length, 2);
  assert.match(staged, /\[\[env\.hope\.services\]\]\nbinding = "MCP"\nservice = "hope-vault"\n/);
  // A binding that names another Worker is the operator's to remove; nothing is rewritten.
  assert.throws(() => stageReleaseBindings(toml + '\n[[env.hope.services]]\nbinding = "FEDERATED_HOLDER"\nservice = "blue-email-holder"\n', 'hope', want), /already binds FEDERATED_HOLDER/);
  assert.throws(() => stageReleaseBindings(toml, 'green', want), /no single \[env\.green\.vars\]/);
  assert.deepEqual(declaredReleaseBindings({ id: 'hope', homeHost: 'h.example' }), { vars: {}, services: {}, home: {} });
});

test('what the builder staged is what the shape check reads', () => {
  const staged = stageReleaseBindings(toml, 'hope', declaredReleaseBindings(decl));
  const file = new URL('./.release-bindings.test.tmp.toml', import.meta.url);
  writeFileSync(file, staged);
  try {
    const vars = wranglerVars(file.pathname, 'hope'), services = wranglerServices(file.pathname, 'hope');
    for (const [k, v] of Object.entries(decl.releaseBindings.runtime.vars)) assert.equal(vars[k], v);
    assert.deepEqual(services, { MCP: 'hope-vault', ...decl.releaseBindings.runtime.services });
    assert.deepEqual(wranglerServices(file.pathname, 'blue'), {});
  } finally { rmSync(file); }
});

test('a release binding is a closed list of public names and values', () => {
  assert.deepEqual(releaseBindingFindings(decl), []);
  assert.deepEqual(releaseBindingFindings({ id: 'hope', homeHost: 'h.example' }), []);
  const with_ = (patch: (r: any) => void) => { const d = structuredClone(decl) as any; patch(d.releaseBindings); return releaseBindingFindings(d).map((f) => f.what); };
  assert.deepEqual(with_((r) => { r.runtime.vars.ORCHESTRATION_LLM = 'x'; }), ['releaseBindings.runtime.vars.ORCHESTRATION_LLM']);
  assert.deepEqual(with_((r) => { r.runtime.vars.CREDENTIAL_EVIDENCE = 'x'; }), ['releaseBindings.runtime.vars.CREDENTIAL_EVIDENCE']);
  assert.deepEqual(with_((r) => { r.runtime.services.MCP = 'other-vault'; }), ['releaseBindings.runtime.services.MCP']);
  assert.deepEqual(with_((r) => { r.runtime.services.FEDERATED_HOLDER = 'hope-runtime'; }), ['releaseBindings.runtime.services.FEDERATED_HOLDER']);
  assert.deepEqual(with_((r) => { r.home.vars.BROKER_PRIVATE_JWK = 'x'; }), ['releaseBindings.home.vars.BROKER_PRIVATE_JWK']);
  assert.deepEqual(with_((r) => { r.runtime.vars.FEDERATED_CREDENTIALS_PROFILE = '{"d":"private"}'; }), ['releaseBindings.runtime.vars.FEDERATED_CREDENTIALS_PROFILE']);
  assert.deepEqual(with_((r) => { r.runtime.vars.FEDERATED_CREDENTIALS_PROFILE = 'two\nlines'; }), ['releaseBindings.runtime.vars.FEDERATED_CREDENTIALS_PROFILE']);
  assert.deepEqual(with_((r) => { r.runtime.vars.FEDERATED_HOME_ORIGIN = 'https://home.blue.example'; }), ['releaseBindings.runtime.vars.FEDERATED_HOME_ORIGIN']);
  // One switch: the Home and the runtime may not disagree about protected naming.
  assert.deepEqual(with_((r) => { r.home.vars.FEDERATED_PROTECTED_NAMING = 'true'; }), ['releaseBindings.home.vars.FEDERATED_PROTECTED_NAMING']);
  assert.deepEqual(with_((r) => { r.home.vars.ESTATE_EMAIL_CREDENTIAL = 'yes'; }), ['releaseBindings.home.vars.ESTATE_EMAIL_CREDENTIAL']);
  assert.deepEqual(with_((r) => { r.home.vars.ESTATE_EMAIL_CREDENTIAL = 'true'; }), []);
  assert.deepEqual(with_((r) => { r.home.vars.ESTATE_ACCOUNT_EMAIL = 'yes'; }), ['releaseBindings.home.vars.ESTATE_ACCOUNT_EMAIL']);
  assert.deepEqual(with_((r) => { r.home.vars.ESTATE_ACCOUNT_EMAIL = 'true'; }), []);
  assert.deepEqual(with_((r) => { r.vault = {}; }), ['releaseBindings.']);
  assert.deepEqual(releaseBindingFindings({ ...decl, homeProvider: 'vercel' }).map((f) => f.what), ['releaseBindings.home.vars.FEDERATED_PROTECTED_NAMING']);
  assert.deepEqual(releaseBindingFindings({ ...decl, extras: { FEDERATED_HOME_ORIGIN: 'https://home.hope.example' } }).map((f) => f.what), ['releaseBindings.runtime.vars.FEDERATED_HOME_ORIGIN']);
  assert.throws(() => declaredReleaseBindings({ ...decl, homeProvider: 'vercel' }), /only a Cloudflare Home/);
});

test('a new estate is still stamped with no release binding of its sibling', () => {
  // The declaration is the only source: an extra named like one is refused at the stamp, as before.
  assert.throws(() => stampEnvBlock('[env.sib]\nname = "sib-runtime"\n[env.sib.vars]\nESTATE_ID = "sib"\n', { id: 'hope', app: 'runtime', names: { runtime: 'hope-runtime', vault: 'hope-vault', edge: 'hope-edge', homeMcp: 'hope-home-mcp', approval: 'hope-approval' },
    hosts: { runtime: 'https://r.example', vault: 'https://v.example', edge: 'https://e.example', homeMcp: 'https://m.example' }, homeOrigin: 'https://home.hope.example', derived: {}, siblingExtras: [],
    extras: { FEDERATED_HOME_ORIGIN: 'https://home.hope.example' },
    sibling: { env: 'sib', declaration: '', workers: {}, hostMap: {}, estateHosts: [], onlyPattern: 'never-matches-x', ownWorkerPattern: 'sib', townWorkerPattern: 'town', townMentions: 'town' } as never }), /approved release/);
});

const live = [
  ...Object.entries({ AP_HOME_TOWN: 'example-town', AP_HOME_ESTATE: 'ap1-estate', AP_HOME_DOMAIN: 'ap1.example.org', AP_HOME_STORAGE: 'd1',
    SIGNIN_LIMIT_EMAIL_SEND_PER_ADDRESS_HOUR: '10', FEDERATED_PROTECTED_NAMING: 'false' }).map(([name, text]) => ({ name, type: 'plain_text', text })),
  { name: 'HOME_AUTH', type: 'd1', id: 'example-id' }, { name: 'BROKER_KID', type: 'secret_text' }, { name: 'ASSETS', type: 'assets' },
];
const template = JSON.parse(readFileSync(new URL('../../apps/home/wrangler.jsonc', import.meta.url), 'utf8'));

test('the generated Home config carries the declared variables and bindings, and nothing live that was not named', () => {
  const bare = homeConfig(template, 'ap1-estate', 'example-town', live).config as { vars: Record<string, string>; services?: unknown };
  // Not named, so not carried: this is the variable a rebuild used to remove.
  assert.equal(bare.vars.FEDERATED_PROTECTED_NAMING, undefined);
  assert.equal(bare.services, undefined);
  const { config, host } = homeConfig(template, 'ap1-estate', 'example-town', live, [{ binding: 'MAILBOX_CHALLENGE', service: 'ap1-estate-mailbox-challenge' }], { FEDERATED_PROTECTED_NAMING: 'false' });
  assert.equal(host, 'ap1.example.org');
  assert.deepEqual(config.vars, { AP_HOME_STORAGE: 'd1', FEDERATED_PROTECTED_NAMING: 'false', SIGNIN_LIMIT_EMAIL_SEND_PER_ADDRESS_HOUR: '10', AP_HOME_DOMAIN: 'ap1.example.org', AP_HOME_TOWN: 'example-town', AP_HOME_ESTATE: 'ap1-estate' });
  assert.deepEqual(config.services, [{ binding: 'MAILBOX_CHALLENGE', service: 'ap1-estate-mailbox-challenge' }]);
  assert.deepEqual(config.d1_databases, [{ binding: 'HOME_AUTH', database_name: 'ap1-estate-home-auth', database_id: 'example-id' }]);
  assert.equal(config.name, 'ap1-estate-home');
  assert.equal((config as { routes?: unknown }).routes, undefined);
  // A declared variable never takes a secret's name, the Home's own settings, or a build input.
  assert.throws(() => homeConfig(template, 'ap1-estate', 'example-town', live, [], { BROKER_KID: 'x' }), /already holds BROKER_KID/);
  assert.throws(() => homeConfig(template, 'ap1-estate', 'example-town', live, [], { AP_HOME_DOMAIN: 'other.example' }), /Invalid Home variable/);
  assert.throws(() => homeConfig(template, 'ap1-estate', 'example-town', live, [], { NEXT_PUBLIC_HOME_ORIGIN: 'https://x.example' }), /Invalid Home variable/);
  assert.throws(() => homeConfig(template, 'ap1-estate', 'example-town', live, [{ binding: 'MAILBOX_CHALLENGE', service: 'ap1-estate-home' }]), /Invalid Home service binding/);
  assert.throws(() => homeConfig(template, 'ap2-estate', 'example-town', live), /reservation/);
});

test('a Home build may add a public input, and may not drop or change a recorded one', () => {
  const recorded = { DEMO_A2A_URL: 'https://r.example', NEXT_PUBLIC_HOME_ORIGIN: 'https://ap1.example.org', NEXT_PUBLIC_HOME_MCP_DELEGATE: '0x' + '7'.repeat(40) };
  const params = { ...recorded, BROKER_PRIVATE_JWK: 'private', RPC_URL: 'https://rpc.example/?k=private', AKCS_TOKEN: 'private', EMPTY: '' };
  // Only the public inputs reach the build: no secret setting of the Home is among them.
  assert.deepEqual(homeBuildInputs(params), recorded);
  assert.deepEqual(Object.keys(homeBuildInputs(params)), Object.keys(recorded).sort());
  assert.deepEqual(checkHomeBuildInputs(recorded, params), { inputs: recorded, added: [] });
  assert.deepEqual(checkHomeBuildInputs(undefined, params).added, Object.keys(recorded).sort());
  assert.deepEqual(checkHomeBuildInputs(recorded, { ...params, NEXT_PUBLIC_NEW: 'x' }).added, ['NEXT_PUBLIC_NEW']);
  const { NEXT_PUBLIC_HOME_MCP_DELEGATE: _gone, ...without } = params;
  assert.throws(() => checkHomeBuildInputs(recorded, without), /missing: NEXT_PUBLIC_HOME_MCP_DELEGATE/);
  assert.throws(() => checkHomeBuildInputs(recorded, { ...params, NEXT_PUBLIC_HOME_MCP_DELEGATE: '' }), /missing: NEXT_PUBLIC_HOME_MCP_DELEGATE/);
  assert.throws(() => checkHomeBuildInputs(recorded, { ...params, DEMO_A2A_URL: 'https://other.example' }), /changed: DEMO_A2A_URL/);
  assert.throws(() => checkHomeBuildInputs(recorded, { ...params, NEXT_PUBLIC_SIGNING_KEY: 'x' }), /named like a secret/);
});
