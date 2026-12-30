import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureNamingGate, ensurePaymentGate } from './naming-gate.mts';
import { homeFederationEnv, stampEnvBlock } from './env-blocks.mts';
import { HOSTED_STEPS, OWN_STEPS, buildStepIds } from './plan.mts';
import { NOT_JOINED, estateServicesChoice, estateServicesDocument, parseFederationBlock, publishedFindings } from './federation.mts';

test('a retry preserves the gate and custody file; the file stays private', () => {
  const dir = mkdtempSync(join(tmpdir(), 'estate-gate-'));
  try {
    const file = join(dir, '.estate-test.local');
    writeFileSync(file, "RPC_URL='https://rpc.example'\n", { mode: 0o644 });
    const first = ensureNamingGate(file);
    assert.deepEqual(ensureNamingGate(file), first);
    assert.match(readFileSync(file, 'utf8'), /^RPC_URL='https:\/\/rpc.example'/);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    writeFileSync(file, 'NAMING_GATE_PRIVATE_KEY=broken\n');
    assert.throws(() => ensureNamingGate(file), /malformed/);
    assert.equal(readFileSync(file, 'utf8'), 'NAMING_GATE_PRIVATE_KEY=broken\n');
  } finally { rmSync(dir, { recursive: true }); }
});

const toml = '[env.faithnet]\nname = "demo-a2a-faithnet"\n[env.faithnet.vars]\nEMAIL_FROM = "old@faithnet.ai"\nEMAIL_ZONES = "faithnet.me"\n[[env.faithnet.send_email]]\nname = "SEND_EMAIL"\n';
const input = {
  id: 'test-estate', app: 'runtime' as const,
  names: { runtime: 'test-runtime', vault: 'test-vault', edge: 'test-edge', homeMcp: 'test-home-mcp', approval: 'test-approval' },
  hosts: { runtime: 'https://runtime.example', vault: 'https://vault.example', edge: 'https://edge.example', homeMcp: 'https://home-mcp.example' },
  homeOrigin: 'https://home.example', derived: {}, siblingExtras: [],
};
test('new estates reject inline evidence credentials and never copy a sibling release key or caller', () => {
  for (const name of ['ISSUANCE_EVIDENCE_ES256_KEY', 'PRESENTATION_EVIDENCE_ES256_KEY', 'CREDENTIAL_EVIDENCE', 'AKCS_CREDENTIAL_ISSUE_TOKEN']) {
    assert.throws(() => stampEnvBlock(toml, { ...input, extras: { [name]: 'synthetic' } }), /scoped secret/);
    const source = toml.replace('EMAIL_FROM =', name + ' = "synthetic"\nEMAIL_FROM =');
    const { block, dropped } = stampEnvBlock(source, input);
    assert.ok(!block.includes(name) && !JSON.stringify({ block, dropped }).includes('synthetic'));
  }
});

test('a new estate does not inherit the sibling\'s published status binding', () => {
  // Its issuer starts in bootstrap mode, where the runtime refuses ISSUER_PUBLISHED (conflicting_publication_bindings).
  const source = toml + '[[env.faithnet.services]]\nbinding = "MCP"\nservice = "demo-mcp-faithnet"\n\n' +
    '[[env.faithnet.services]]\nbinding = "ISSUER_PUBLISHED"\nservice = "demo-mcp-faithnet"\nentrypoint = "IssuerPublicStatus"\n';
  const { block, dropped } = stampEnvBlock(source, input);
  assert.match(block, /binding = "MCP"\nservice = "test-vault"/);
  assert.doesNotMatch(block, /ISSUER_PUBLISHED|IssuerPublicStatus/);
  assert.ok(dropped.some((d) => d.startsWith('ISSUER_PUBLISHED')));
});

test('hosted outbound mail is explicitly configured without inheriting inbound zones', () => {
  const { block } = stampEnvBlock(toml, { ...input, outboundEmail: { from: 'invites@faithnet.ai', name: 'Test Estate' } });
  assert.match(block, /\[\[env.test-estate.send_email\]\]/);
  assert.match(block, /EMAIL_FROM = "invites@faithnet.ai"/);
  assert.match(block, /EMAIL_FROM_NAME = "Test Estate"/);
  assert.doesNotMatch(block, /EMAIL_ZONES|old@/);
});
test('cross-account mail requires the owner to configure a sender', () => {
  assert.doesNotMatch(stampEnvBlock(toml, { ...input, crossAccount: true }).block, /send_email|EMAIL_FROM/);
  const { block } = stampEnvBlock(toml, { ...input, crossAccount: true, outboundEmail: { from: 'signin@owner.example', name: 'Owner' } });
  assert.match(block, /send_email/);
  assert.match(block, /signin@owner.example/);
});
test('hosted approval precedes Home launch; an owner gets approval from the town finish step', () => {
  assert.ok(HOSTED_STEPS.indexOf('names') < HOSTED_STEPS.indexOf('home'));
  assert.ok(OWN_STEPS.finish.includes('names'));
  assert.ok(!(OWN_STEPS.estate as readonly string[]).includes('names'));
});

test("a stamped vault gets ITS OWN audit archive bucket, never faithnet's (and keeps the hourly cron)", () => {
  const vaultToml = readFileSync('apps/vault/wrangler.toml', 'utf8');
  const { block } = stampEnvBlock(vaultToml, { ...input, app: 'vault' as const, from: 'faithnet' });
  assert.match(block, /\[\[env.test-estate.r2_buckets\]\]\nbinding = "AUDIT_ARCHIVE"\nbucket_name = "test-estate-vault-audit-archive"/);
  assert.doesNotMatch(block, /faithnet-vault-audit-archive/);
  assert.match(block, /\[env.test-estate.triggers\]\ncrons = \["17 \* \* \* \*"\]/);
});

test("aims-w2 H10 — a stamped RUNTIME gets its own runtime audit archive, the chain writer, and only the retention cron", () => {
  const runtimeToml = readFileSync('apps/agent-runtime/wrangler.toml', 'utf8');
  const { block } = stampEnvBlock(runtimeToml, { ...input, app: 'runtime' as const, from: 'faithnet' });
  assert.match(block, /\[\[env.test-estate.r2_buckets\]\]\nbinding = "AUDIT_ARCHIVE"\nbucket_name = "test-estate-runtime-audit-archive"/);
  assert.doesNotMatch(block, /faithnet-runtime-audit-archive|test-estate-vault-audit-archive/);
  assert.match(block, /name = "AUDIT_CHAIN", class_name = "AuditChainDO"/);
  assert.match(block, /\[env.test-estate.triggers\]\ncrons = \["17 \* \* \* \*"\]/);
  assert.doesNotMatch(block, /\*\/2 \* \* \* \*/); // faithnet's cache warmer is not copied
});
test('a new estate\'s vault does not take faithnet\'s declared vault settings', () => {
  const vaultToml = '[env.faithnet]\nname = "faithnet-vault"\n[env.faithnet.vars]\nLEGACY_VAULT_KEY_BINDINGS = "allow-until-rebind"\nLEGACY_VAULT_KEY_DELEGATION_MANAGERS = "0x710cb1bF08C234Df397e0910331e0A29710EF4F7"\nVAULT_KEEP = "yes"\n';
  const { block } = stampEnvBlock(vaultToml, { ...input, app: 'vault' as const });
  assert.doesNotMatch(block, /LEGACY_VAULT_KEY/);
  assert.match(block, /VAULT_KEEP = "yes"/);
});

// ── the federation step (spec 460) ───────────────────────────────────────────────────────────────────────────
const fa = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const fedBlock = { coin: { commonsChainId: 3431798, coin: fa(0x11), credits: fa(0x12), services: fa(0x13), desk: fa(0x14), bridge: fa(0x15), commonsSubregistries: { me: fa(0x16), org: fa(0x17), church: fa(0x18), team: fa(0x19), circle: fa(0x1a) } }, approvals: 'https://federation.example/approvals' };

test('federation runs where the estate\'s keys are, after its estate agent exists, and every step it names is in the builder', () => {
  assert.ok(HOSTED_STEPS.indexOf('federation') > HOSTED_STEPS.indexOf('estate-name'));
  assert.ok(HOSTED_STEPS.indexOf('federation') > HOSTED_STEPS.indexOf('names'));
  assert.ok(HOSTED_STEPS.indexOf('federation') < HOSTED_STEPS.indexOf('check'));
  const own = OWN_STEPS.estate as readonly string[];
  assert.ok(own.indexOf('federation') > own.indexOf('estate-name') && own.indexOf('federation') < own.indexOf('handover'));
  assert.ok(!(OWN_STEPS.town as readonly string[]).includes('federation') && !(OWN_STEPS.finish as readonly string[]).includes('federation'));
  // The site's agree test, held here too: every id the plan names has a step in run.mts's table.
  const run = readFileSync('scripts/estate-oneclick/run.mts', 'utf8');
  const table = run.slice(run.indexOf('const steps: Record<string, Step> = {'));
  for (const id of new Set([...buildStepIds('town'), ...buildStepIds('own')].filter((x) => x !== 'handover'))) {
    assert.ok(new RegExp(`^  ('${id}'|${id}): \\{$`, 'm').test(table), `the builder has a step ${id}`);
  }
});

test('a town without a federation block has not joined: the step is skipped; a malformed one stops the build', () => {
  assert.equal(parseFederationBlock(undefined), null);
  assert.equal(NOT_JOINED, 'the town has not joined the federation coin');
  const f = parseFederationBlock(fedBlock)!;
  assert.equal(f.coin.credits, fa(0x12));
  assert.equal(f.approvals, 'https://federation.example/approvals');
  assert.throws(() => parseFederationBlock({ coin: { ...fedBlock.coin, desk: '0x1' } }), /desk is not an address/);
  assert.throws(() => parseFederationBlock({ coin: { ...fedBlock.coin, commonsChainId: 'x' } }), /commonsChainId/);
  assert.throws(() => parseFederationBlock({ coin: { ...fedBlock.coin, commonsSubregistries: { 'Bad!': fa(1) } } }), /bad ending/);
});

test('by default the estate pays nothing: no amounts chosen (left as on chain), no rules', () => {
  assert.deepEqual(estateServicesChoice(undefined), { dailyCap: null, limit: null, rules: [] });
  assert.deepEqual(estateServicesChoice({ dailyCap: '50', limit: '2.5' }), { dailyCap: 50_000000n, limit: 2_500000n, rules: [] });
  assert.throws(() => estateServicesChoice({ dailyCap: 'lots' }), /dailyCap is not whole APrim/);
  assert.throws(() => estateServicesChoice({ rules: {} as never }), /rules is not a list/);
});

test('the Home\'s ESTATE_SERVICES_JSON: the town\'s coin, this treasury, the estate\'s name — parsed back by the Home\'s own parser', () => {
  const treasury = fa(0xabc);
  const { json, parsed } = estateServicesDocument({ chainId: 3432062, coin: parseFederationBlock(fedBlock)!.coin, estateName: 'Grace Chapel', treasury, dailyCap: 1000_000000n, rules: [] });
  const doc = JSON.parse(json);
  assert.equal(doc.federation.coin.chainId, 3432062);
  assert.equal(doc.federation.coin.commonsChainId, 3431798);
  assert.deepEqual(doc.credits, { estateName: 'Grace Chapel', treasury, dailyCap: '1000', rules: [] });
  assert.equal(doc.credits.estateId, undefined, 'the estate id defaults to the treasury\'s own padded address');
  assert.equal(parsed.credits!.estateId, `0x${'0'.repeat(61)}abc`);
  assert.equal(parsed.coin.commonsSubregistries.circle, fa(0x1a));
  const rules = [{ id: 'email-verified', badge: 'email-verified', limit: '100', kinds: ['naming'] }];
  assert.equal(estateServicesDocument({ chainId: 1, coin: fedBlock.coin, estateName: 'X', treasury, dailyCap: 0n, rules }).parsed.credits!.rules[0].id, 'email-verified');
  assert.throws(() => estateServicesDocument({ chainId: 1, coin: fedBlock.coin, estateName: 'X', treasury, dailyCap: 0n, rules: [{ id: 'x', badge: 'none', limit: '1', kinds: ['naming'] }] }), /badge/);
});

test('the payment gate key is minted once, kept beside the naming gate, and goes to the Home as a sensitive setting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'estate-pay-gate-'));
  try {
    const file = join(dir, '.estate-test.local');
    const naming = ensureNamingGate(file);
    const pay = ensurePaymentGate(file);
    assert.deepEqual(ensurePaymentGate(file), pay);
    assert.deepEqual(ensureNamingGate(file), naming);
    assert.notEqual(pay.address, naming.address);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const env = homeFederationEnv({ paymentGateKey: pay.key, servicesJson: '{"federation":{}}' });
    assert.deepEqual(Object.keys(env.sensitive), ['ESTATE_PAYMENT_GATE_PRIVATE_KEY']);
    // A vault gate: no key at all, only the services document.
    const vault = homeFederationEnv({ servicesJson: '{}' });
    assert.deepEqual(vault.sensitive, {});
    assert.deepEqual(Object.keys(vault.plain), ['ESTATE_SERVICES_JSON']);
    assert.deepEqual(Object.keys(env.plain), ['ESTATE_SERVICES_JSON']);
    assert.throws(() => homeFederationEnv({ paymentGateKey: 'x', servicesJson: '{}' }), /malformed/);
  } finally { rmSync(dir, { recursive: true }); }
});

test('the step\'s check: the Home publishes naming gate, payment gate, treasury and name, or the step fails', () => {
  const want = { gate: fa(1), namingGate: fa(2), treasury: fa(3), estateName: 'Grace Chapel' };
  assert.deepEqual(publishedFindings({ enabled: true, ...want, gate: fa(1).toUpperCase().replace('0X', '0x') }, want), []);
  assert.match(publishedFindings({ enabled: false }, want).join(), /does not publish/);
  assert.match(publishedFindings({ enabled: true, ...want, namingGate: null }, want).join(), /namingGate is null/);
  assert.match(publishedFindings({ enabled: true, ...want, treasury: fa(9) }, want).join(), /treasury is/);
});

test('Cloudflare Home rebuilds retain only explicit email address send limits', async () => {
  const {emailSendLimits} = await import('./cloudflare-home.mts');
  const hour = 'SIGNIN_LIMIT_EMAIL_SEND_PER_ADDRESS_HOUR';
  const day = 'SIGNIN_LIMIT_EMAIL_SEND_PER_ADDRESS_DAY';
  const plain = (name:string, text:string) => ({name,type:'plain_text',text});
  assert.deepEqual(emailSendLimits([]), {});
  assert.deepEqual(emailSendLimits([
    plain(hour,'7'), plain(day,'19'), plain('SIGNIN_LIMIT_SEND_PER_ADDRESS_HOUR','3'),
    plain('SIGNIN_LIMIT_EMAIL_VERIFY_PER_ADDRESS_DAY','8'), plain('UNRELATED','1'),
    {name:'PRIVATE',type:'secret_text',text:'private'},
  ]), {[hour]:'7',[day]:'19'});
  assert.deepEqual(emailSendLimits([plain(hour,'8'),{name:day,type:'secret_text',text:'99'}]), {[hour]:'8'});
  assert.deepEqual(emailSendLimits([{name:hour,type:'json',text:'5'},plain(day,'21')]), {[day]:'21'});
  for (const text of ['', '0', '-2', '1.5', '1e3', '9007199254740992', 'private']) {
    assert.throws(() => emailSendLimits([plain(hour,text)]), {message:hour+' must be a positive whole number'});
  }
  assert.throws(() => emailSendLimits([{name:day,type:'plain_text'}]), /positive whole number/);
  assert.throws(() => emailSendLimits([plain(day,'1'),plain(day,'2')]), /positive whole number/);
});

test('the Cloudflare operator must reserve the exact estate, town, domain and isolated auth store', async () => {
  const {reservation} = await import('./cloudflare-home.mts');
  const bindings = [
    ...Object.entries({AP_HOME_TOWN:'example-town', AP_HOME_ESTATE:'ap1-estate',
      AP_HOME_DOMAIN:'ap1.example.org',AP_HOME_STORAGE:'d1'}).map(([name,text])=>({name,type:'plain_text',text})),
    {name:'HOME_AUTH',type:'d1',id:'example-id'},
  ];
  assert.deepEqual(reservation('ap1-estate','example-town',bindings), {host:'ap1.example.org',db:'example-id'});
  assert.throws(()=>reservation('ap2-estate','example-town',bindings));
  assert.throws(()=>reservation('ap1-estate','other',bindings));
  assert.throws(()=>reservation('ap1-estate','example-town',bindings.slice(0,-1)));
});

test('the generated Cloudflare Home must keep signed email redirect rejection for the intended Worker', async () => {
  const {checkHomeConfig} = await import('./cloudflare-home.mts');
  const name = 'ap1-estate-home';
  const template = JSON.parse(readFileSync(new URL('../../apps/home/wrangler.jsonc',import.meta.url),'utf8'));
  checkHomeConfig({...template,name},name);
  assert.throws(()=>checkHomeConfig(template,name),/different Worker/);
  for (const compatibility_flags of [undefined,'fetch_redirect_error',['nodejs_compat'],['fetch_redirect_error','no_fetch_redirect_error']]) {
    assert.throws(()=>checkHomeConfig({name,compatibility_flags},name),/fetch_redirect_error/);
  }
});

test('verify the deployed Home version and its live flags without printing Worker metadata', async () => {
  const {checkHomeDeployment} = await import('./cloudflare-home.mts');
  const name = 'ap1-estate-home', id = 'a0000000-1111-2222-3333-444444444444';
  const output = 'Uploaded Worker\nCurrent Version ID: '+id+'\n';
  const active = {version_id:id,percentage:100};
  const version = {id,resources:{script_runtime:{compatibility_flags:['fetch_redirect_error']}}};
  const verify = (versions:unknown, detail:unknown, log:string|null=output) => checkHomeDeployment(name,log,args=>{
    assert.deepEqual(args.slice(-3),['--name',name,'--json']);
    if (args[0]==='deployments') {
      assert.equal(args[1],'status');
      return JSON.stringify({versions});
    }
    assert.deepEqual(args,['versions','view',id,'--name',name,'--json']);
    return JSON.stringify(detail);
  });
  assert.equal(verify([active],version),id);
  assert.equal(verify([active],version,null),id);
  assert.throws(()=>verify([active],version,output.replace('a0000000','b0000000')),/serving all traffic/);
  assert.throws(()=>verify([active],{id},null),/fetch_redirect_error/);
  for (const traffic of [[],[{...active,version_id:'stale'}],[{...active,percentage:90},active]]) {
    assert.throws(()=>verify(traffic,version),/serving all traffic/);
  }
  assert.throws(()=>verify([active],{...version,id:'other'}),/Unexpected Home version/);
  for (const compatibility_flags of [undefined,[],['fetch_redirect_error','no_fetch_redirect_error']]) {
    assert.throws(()=>verify([active],{id,resources:{script_runtime:{compatibility_flags}}}),/fetch_redirect_error/);
  }
  assert.throws(()=>checkHomeDeployment(name,'no version',()=>assert.fail()),/Missing Home version/);
  for (const inspect of [()=>'{sensitive',()=>{throw Error('sensitive');}]) {
    assert.throws(()=>checkHomeDeployment(name,output,inspect),{message:'Could not read deployed Home metadata'});
  }
});

test('private credential services and grants never move between estates on a shared account', () => {
  const names = ['FEDERATED_HOLDER','FEDERATED_TRUST','FEDERATED_SPONSOR','FEDERATED_RECEIPTS','FEDERATED_ISSUERS','ISSUER_PUBLICATION','ISSUER_STATUS_VAULT','ISSUER_STATUS_REVISION','ESTATE_MEMBERSHIP_ISSUER','ESTATE_MEMBERSHIP_TRUST'];
  const keys = ['ISSUER_PUBLICATION_PINS','ESTATE_MEMBERSHIP_ISSUER_TOKEN','ESTATE_MEMBERSHIP_TRUST_PINS','FEDERATED_HOME_ORIGIN','FEDERATED_PROTECTED_NAMING','FEDERATED_CREDENTIALS_PROFILE','FEDERATED_CREDENTIALS_PROFILE_1'];
  const config = toml.replace('EMAIL_FROM =',keys.map(k=>k+' = "private-setting"\n').join('')+'EMAIL_FROM =') +
    names.map(k=>"[[env.faithnet.services]]\nbinding = '"+k+"'\nservice = \"private-worker\"\n").join('');
  const { block, dropped } = stampEnvBlock(config, { ...input, commonRuntimeKeys:keys });
  assert.doesNotMatch(block, /FEDERATED_|ESTATE_MEMBERSHIP_|private-worker|private-setting/);
  for (const key of [...keys,...names]) {
    assert.ok(dropped.some(line=>line.startsWith(key+' ')));
    assert.throws(()=>stampEnvBlock(toml,{...input,extras:{[key]:'unapproved'}}), /approved release/);
  }
});
