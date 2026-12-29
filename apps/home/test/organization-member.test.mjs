// A browser signs and hands the real commands to Ask, then reviews and exports
// one private response. Only the upstream session, signed decision drafts,
// chain observations and agent storage are disposable test fixtures.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';
import { tsImport } from 'tsx/esm/api';
import { keccak256, parseErc6492Signature, recoverAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { hashDelegation, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { accountCredentialBody, accountDigest, accountRequestBody, encodeAccountObject,
  newAccountAnchorSalt as digest, secureAccountBody, verifyAccountSubjectControl,
} from '@agenticprimitives/verifiable-credentials/account';

const home = new URL('../', import.meta.url);
const require = createRequire(new URL('../../package.json', home));
const { build } = createRequire(require.resolve('tsx'))('esbuild');
const load = file => tsImport('../../agent-runtime/src/organization-member-' + file + '.ts', import.meta.url);
const { organizationMemberAction } = await load('session');
const { membershipSharing } = await load('sharing');
const { membershipDecisionDigest } = await load('decisions');
const { agreement } = await load('providers');
const { membershipScope } = await load('profile');
const { BOUND_MEMBERSHIP_PROFILE, boundMembershipAgreement, boundMembershipWrapper } =
  await tsImport('../../shared/src/membership-exchange.ts', import.meta.url);

async function browserBundle() {
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(home), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { PrivateMembershipHolder } from './src/components/portal/PrivateMembershipHolder';
      import { OrganizationMembership } from './src/components/portal/OrganizationMembership';
      const root = createRoot(document.getElementById('root'));
      window.show = (owner, props) => {
        window.owner = owner;
        if (props.approval) Object.assign(props.approval, { resume:()=>{ window.resumed=true; },cancel:()=>{} });
        root.render(<OrganizationMembership {...props}/>);
      };
      window.privateHolder = (ports, recordKey, draft) => {
        root.render(<PrivateMembershipHolder
          ports={{...ports,now:()=> Math.floor(Date.now()/1000),sign:window.privateSign,send:window.send}}
          request={async command=>{ window.commands.push(command); }}
          enrollment={{ draft, accept:window.accept }} recordKey={recordKey}/>);
      };
      window.clearHolder = () => root.render(null);
      window.commands = [];
      window.addEventListener('ap:ask', e => window.commands.push(e.detail.command));
    ` },
    platform: 'browser', bundle: true, write: false, jsx: 'automatic',
    define: { 'process.env.NODE_ENV':'"production"', 'process.env':'{}',
      'process.env.NEXT_PUBLIC_HOME_ROUTING':'"owner-choice"', 'process.env.NEXT_PUBLIC_HOME_CREDENTIALS':'"private"',
      'process.env.NEXT_PUBLIC_HOME_MEMBERSHIP':'"enabled"' },
    plugins: [{ name: 'fixtures', setup(builder) {
      builder.onResolve({ filter:/\/(session|onboarding|ask|chain|agent-account)$/ }, () => ({ path:'fixtures', namespace:'test' }));
      builder.onLoad({ filter:/.*/, namespace:'test' }, () => ({ contents:`
        export const useSession = () => ({ agentAddress:window.owner, agentDeployed:true, profile:{credential:'email'},
          session:{token:'test-' + window.owner,via:'email'} });
        export const resolveVia = () => 'email', signHashFor = async (_,owner) => digest => window.sign(owner,digest);
        export const readCustodyEpoch = async () => 1n, CHAIN_ID=31337, CHAIN={id:31337},
          CONTRACTS={delegationManager:'0x'+'a'.repeat(40)};
        export const askIsAvailable = () => true;
        export const homeScope = async ({kind}) => ({capabilities:[kind === 'org' ? 'credential.issue' : 'credential.request']});
      ` }));
    } }],
  });
  return outputFiles[0].text;
}

test('a nameless member, a steward and a workshop use distinct approved actions', async t => {
  const bundle = await browserBundle();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers:'block', viewport:{ width:390, height:860 } });
  page.setDefaultTimeout(5000);
  const origin = 'https://home.example.test';
  const now = () => Math.floor(Date.now()/1000), start = now();
  const csrf = Buffer.from(JSON.stringify({ origin, ts:start })).toString('base64url') + '.fixture';
  const address = n => '0x' + n.repeat(40);
  const org = address('1'), member = address('2'), steward = address('3'), workshop = address('4'), chainId = 31337;
  const wire = {delegator:org, delegate:address('5'), authority:ROOT_AUTHORITY,
    salt:'7', caveats:[], signature:'0x03'};
  const mandateDigest = hashDelegation({...wire,salt:7n},chainId,address('a'));
  const keys = Object.fromEntries([org,member,steward,workshop].map(a => [a,privateKeyToAccount(generatePrivateKey())]));
  const workshopDid = 'did:pkh:eip155:31337:' + workshop;
  const scope = membershipScope(chainId,org,member,'ap-account-v1');
  const { issuer,subject:holder,organization,profile } = scope;
  const pins = { definitionDigest:digest(),agreementDigest:digest(),policyDigest:digest() };
  const window = { ...pins,validFrom:start-60,validUntil:start+600 };
  const limits = { termsContext:'urn:ap:terms:org',maxHeadAgeSeconds:60,maxAnchorDelaySeconds:60 };
  const pilot = { ...window,...limits,type:'ap.organization-member-pilot.v1',profile,org,chainId,participants:[accountDigest(scope)] };
  const agreementPins = agreement(pilot,organization);
  const sign = who => ({did:'did:pkh:eip155:31337:' + who,custodyEpoch:1,signTypedData:d=>keys[who].signTypedData(d)});
  const credential = await secureAccountBody('ApCredentialV1',accountCredentialBody({issuer,subject:holder,
    definitionDigest:pins.definitionDigest,agreement:agreementPins,claims:{member:true,organization},
    validFrom:start-30,validUntil:start+900 }),pins.agreementDigest,sign(org));
  const recordKey = 'credential.received:organization:ap-account-v1:' + accountDigest(credential);
  const requestDigest = digest(), opening = digest(), anchorSalt = digest();
  const record = {type:'ap.organization-member.v1',profile,requestDigest,opening,credential:encodeAccountObject(credential)};
  const block = { timestamp:start-1,number:50n,hash:digest() };
  const accounts = { async readAccountSignature(q) {
    return {kind:'smart-agent',custodyEpoch:1,block,signatureValid:
      await recoverAddress({hash:q.digest,signature:q.signature}) === keys[q.address].address};
  } };
  const challenges = new Set();
  const env = { CHAIN_ID:String(chainId),ORGANIZATION_MEMBER_PILOT:JSON.stringify(pilot),ORGANIZATION_MEMBER_WORKSHOP:workshopDid,
    ORGANIZATION_MEMBER_HOLDER: { ...accounts, issuerTrust:async()=>({kind:'trusted'}),status:async()=>({kind:'clear',block}),
      standing:async()=>({anchorSalt}),issuanceAnchor:async()=>({kind:'anchored',block}) },
    ORGANIZATION_MEMBER_DECISIONS: {
      async bindMandate(input) {
        return input.member === member && input.org === org && input.steward === steward &&
          accountDigest(input.wire) === accountDigest(wire) ? { mandateDigest } : null;
      },
      async draft({purpose,signer}) {
        const admittedAt = new Date((start-60)*1000).toISOString();
        const consent = purpose === 'consent';
        const target = consent ? scope : {...scope,admittedAt,steward,requestDigest,mandateDigest};
        const scopeDigest = accountDigest(target);
        const envelope = {purpose,signer,chainId,custodyEpoch:1,scopeDigest,agreementDigest:pins.agreementDigest,
          decision:consent ? {owner:member,scopeDigest,situationDigest:digest(),consent:{...window,...limits,
            org,member,profile,chainId,requestDigest,revision:1,status:'active'}} :
            {...window,admittedAt,status:'active',scopeDigest,controlDigest:digest(),membershipEpoch:2,
              admissionDigest:digest(),acceptanceDigest:digest(),membershipUntil:start+1000,
              credentialValidFrom:start-5,credentialValidUntil:start+900} };
        const nonce = digest();
        if (consent) challenges.add(nonce);
        return {scope:target,envelope,...(consent && {challenge:{issuer,subject:holder,nonce,
          agreementDigest:pins.agreementDigest,definitionDigest:pins.definitionDigest,created:start,expires:start+60}})};
      },
      async submit({envelope,control}) {
        const hash = membershipDecisionDigest(envelope);
        if (await recoverAddress({hash,signature:envelope.signature}) !== keys[envelope.signer].address) return null;
        if (envelope.purpose === 'consent' && (await verifyAccountSubjectControl({
          ...control,agreement:agreementPins,ports:{now,accounts,consumeChallenge:async q =>
            ({kind:challenges.delete(q.nonce) ? 'consumed' : 'refused'})},
        })).result !== 'valid') return null;
        return {accepted:true};
      },
    } };
  const rows = new Map();
  const call = async (owner,op,c) => owner !== member || op !== 'internal.holder.organization' ? {ok:false}
    : c.action === 'share' ? membershipSharing({get:async k=>rows.get(k),put:async(k,v)=>rows.set(k,v)},c.command,now())
    : c.action === 'read' && c.key === recordKey ? {ok:true,owner,key:c.key,record} : {ok:false};
  const calls = [], signatures = [], errors = [];
  let channelBinding;
  await page.exposeFunction('sign', async (owner,hash) => {signatures.push(owner);return keys[owner].sign({hash});});
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
    const r = route.request();
    if (r.url() === origin + '/') return route.fulfill({contentType:'text/html',body:'<div id="root"></div>'});
    if (r.url() === origin + '/a2a/auth/csrf') return route.fulfill({json:{token:csrf}});
    if (r.url() !== origin + '/a2a/session/organization-member' || r.headers()['x-csrf-token'] !== csrf ||
        !r.headers().authorization?.startsWith('Bearer test-')) {errors.push(r.url());return route.abort();}
    const command = r.postDataJSON();
    calls.push(command.action);
    const answer = await organizationMemberAction(env,r.headers().authorization.slice('Bearer test-'.length),command,call);
    if (command.action === 'introduce') channelBinding = answer?.channelBinding;
    return route.fulfill(answer ? {json:answer} : {status:409,json:{error:'membership_unavailable'}});
  });
  await page.goto(origin);
  await page.addScriptTag({content:bundle});
  const show = (owner,props) => page.evaluate(([a,p])=>window.show(a,p),[owner,props]);
  const button = name => page.getByRole('button',{name});
  await show(member,{});
  await page.getByLabel('Organization account').fill(member);
  await expect(button('Review storage and request')).toBeDisabled();
  await page.getByLabel('Organization account').fill(org);
  await button('Review storage and request').click();
  await button('Cancel').click();
  assert.deepEqual(signatures,[]);
  await button('Review storage and request').click();
  await button('Agree and request in Ask').click();
  await expect(button('Resume in Ask')).toBeVisible();
  await show(steward,{organization:org});
  await page.getByLabel('Member account').fill(member);
  await button('Continue in Ask').click();
  // The Ask now mints its mandate. Stand in for that UI step and resume this exact turn.
  assert.deepEqual(calls,['draft','draft','decide']);
  await show(steward,{organization:org,approval:{member,steward,wire}});
  await button('Review issuance').click();
  await button('Approve this credential').click();
  await page.waitForFunction(()=>window.resumed);
  const commands = await page.evaluate(()=>window.commands);
  assert.deepEqual(commands.map(c=>[c.toolId,c.args]),[
    ['credential.request',{org,credentialType:'OrganizationMember'}],
    ['credential.issue',{org,member,credentialType:'OrganizationMember'}],
  ]);
  assert.equal(JSON.stringify(commands).includes(requestDigest),false);
  await show(member,{recordKey});
  await expect(button('Check membership')).toBeVisible();
  assert.deepEqual(calls,['draft','draft','decide','draft','decide']);
  await button('Check membership').click();
  await page.getByText('Prove membership to the workshop').click();
  await page.getByLabel('Pairing code').fill(digest());
  const [intro] = await Promise.all([page.waitForEvent('download'),button('Sign and download introduction').click()]);
  assert.equal(intro.suggestedFilename(),'introduction.json');
  const request = encodeAccountObject(await secureAccountBody('ApRequestV1',accountRequestBody({agreement:agreementPins,
    holder,issuer,'verifier':workshopDid,channelBinding,definitionDigest:pins.definitionDigest,purpose:'workshop-admission',
    retentionSeconds:0,onwardSharing:false,now:now()}),pins.agreementDigest,sign(workshop)));
  await page.getByLabel('Workshop request').setInputFiles({name:'request.json',mimeType:'application/json',buffer:Buffer.from(request)});
  await expect(button('Approve and download presentation')).toBeVisible();
  assert.deepEqual(signatures,[member,member,steward,member]);
  assert.equal((await page.content()).includes(opening),false);
  const [vp] = await Promise.all([page.waitForEvent('download'),button('Approve and download presentation').click()]);
  const answer = JSON.parse(await readFile(await vp.path(),'utf8'));
  assert.deepEqual(Object.keys(answer).sort(),['channelBinding','opening','presentation','request']);
  assert.equal(answer.opening,opening);
  assert.equal(answer.request,request);
  assert.deepEqual(calls.slice(-5),['check','introduce','review','approve','present']);
  assert.deepEqual(signatures,[member,member,steward,member,member]);
  assert.deepEqual(errors,[]);
});

test('an enrolled custodian separately approves every release of account setup in a private client', async t => {
  const bundle = await browserBundle();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers:'block', viewport:{ width:390, height:860 } });
  page.setDefaultTimeout(7000);
  const now = () => Math.floor(Date.now()/1000), start = now(), chainId = 31337;
  const address = n => '0x' + n.repeat(40);
  const org = address('1'), member = address('2'), workshop = address('3');
  const scope = membershipScope(chainId,org,member,'ap-account-v1'), scopeDigest = accountDigest(scope);
  const { issuer, subject:holder, organization, profile } = scope;
  const workshopDid = 'did:pkh:eip155:31337:' + workshop;
  const keys = Object.fromEntries([org,member,workshop].map(a => [a,privateKeyToAccount(generatePrivateKey())]));
  const boundHolder = {profile:BOUND_MEMBERSHIP_PROFILE,baseAgreementDigest:digest(),policyDigest:digest()};
  const agreementDigest = boundMembershipAgreement(boundHolder);
  const factoryCalldata = digest();
  const plan = { chainId, address:member, factory:address('4'), factoryCalldata, initializationDigest:keccak256(factoryCalldata),
    baseAgreementDigest:boundHolder.baseAgreementDigest, policyDigest:boundHolder.policyDigest };
  const ports = {plan,holder,issuer,workshopDid,agreementDigest};
  const pins = {definitionDigest:digest(),policyDigest:digest(),agreementDigest,validFrom:start-60,validUntil:start+600};
  const limits = {termsContext:'urn:ap:church',maxHeadAgeSeconds:60,maxAnchorDelaySeconds:60};
  const pilot = {...pins,...limits,chainId,org,profile,type:'ap.organization-member-pilot.v1',participants:[scopeDigest],boundHolder};
  const rules = agreement(pilot,organization), block = {timestamp:start-1,number:10n,hash:digest()};
  const sign = who => ({did:'did:pkh:eip155:31337:' + who,custodyEpoch:1,signTypedData:d=>keys[who].signTypedData(d)});
  const credential = await secureAccountBody('ApCredentialV1',accountCredentialBody({issuer,subject:holder,
    definitionDigest:pins.definitionDigest,agreement:rules,claims:{member:true,organization},
    validFrom:start-30,validUntil:start+900 }),agreementDigest,sign(org));
  const key = 'credential.received:organization:ap-account-v1:' + accountDigest(credential);
  const requestDigest = digest(), opening = digest(), anchorSalt = digest();
  const record = {type:'ap.organization-member.v1',profile,requestDigest,opening,credential:encodeAccountObject(credential)};
  const decision = {purpose:'acceptance',chainId,signer:member,custodyEpoch:0,agreementDigest,scopeDigest,
    decision:{status:'active',membershipEpoch:1,membershipUntil:start+1000,admissionDigest:digest(),
      admittedAt:new Date((start-60)*1000).toISOString()}};
  let accepted, consent;
  const env = {
    CHAIN_ID:String(chainId),ORGANIZATION_MEMBER_PILOT:JSON.stringify(pilot),ORGANIZATION_MEMBER_WORKSHOP:workshopDid,
    ORGANIZATION_MEMBER_DECISIONS:{
      async draft() {
        const envelope = {purpose:'consent',chainId,signer:member,custodyEpoch:0,agreementDigest,scopeDigest,
          decision:{owner:member,scopeDigest,situationDigest:digest(),consent:{...pins,...limits,
            profile,requestDigest,org,member,chainId,revision:1,status:'active'}}};
        return {scope,envelope,challenge:{issuer,subject:holder,agreementDigest,definitionDigest:pins.definitionDigest,
          nonce:digest(),created:start,expires:start+60}};
      },
      async submit(input) { consent = input; return {accepted:true}; },
    },
    ORGANIZATION_MEMBER_BOUND_HOLDER:{
      policyDigest:plan.policyDigest,enrollment:async()=>plan,
      async readBoundHolderSignature(q) {
        if (q.address !== member || q.wrapper !== boundMembershipWrapper(plan,q.innerSignature) ||
            await recoverAddress({hash:q.digest,signature:q.innerSignature}) !== keys[member].address) return {kind:'refused'};
        return {kind:'verified',block,custodyEpoch:0,deployed:false,path:'simulated-6492'};
      },
    },
    ORGANIZATION_MEMBER_HOLDER:{
      async readAccountSignature(q) {return {kind:'smart-agent',custodyEpoch:1,block,signatureValid:
        q.address !== member && await recoverAddress({hash:q.digest,signature:q.signature}) === keys[q.address].address};},
      issuerTrust:async()=>({kind:'trusted'}),status:async()=>({kind:'clear',block}),
      standing:async()=>({anchorSalt}),issuanceAnchor:async()=>({kind:'anchored',block}),
    },
  };
  const rows = new Map(), errors = [], calls = [], signatures = [];
  const call = async (owner,op,c) => owner !== member || op !== 'internal.holder.organization' ? {ok:false}
    : c.action === 'share' ? membershipSharing({get:async k=>rows.get(k),put:async(k,v)=>rows.set(k,v)},c.command,now())
    : c.action === 'read' && c.key === key ? {ok:true,owner,key,record} : {ok:false};
  let channelBinding;
  await page.exposeFunction('privateSign', async hash => { signatures.push(hash); return keys[member].sign({hash}); });
  await page.exposeFunction('accept', async a => { accepted = a; });
  await page.exposeFunction('send', async command => {
    calls.push(command.action);
    assert.equal(command.profile,BOUND_MEMBERSHIP_PROFILE);
    const reply = await organizationMemberAction(env,member,command,call,now);
    if (command.action === 'introduce') channelBinding = reply?.channelBinding;
    return reply;
  });
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>{
    if (route.request().url() === 'https://enrolled.example.test/')
      return route.fulfill({contentType:'text/html',body:'<div id="root"></div>'});
    errors.push('Unexpected network request');
    return route.abort();
  });
  await page.goto('https://enrolled.example.test/');
  await page.addScriptTag({content:bundle});
  const button = name => page.getByRole('button',{name});
  const show = () => page.evaluate(args=>window.privateHolder(...args),[ports,key,decision]);
  const review = page.getByRole('group',{name:'Review private disclosure'});
  await show();
  await button('Review membership acceptance').click();
  await expect(review).toContainText(issuer);
  await expect(review).toContainText('initial custodians and recovery details');
  await button('Decline').click();
  await expect(page.getByRole('status')).toContainText('Declined');
  assert.equal(signatures.length,0);
  assert.equal(accepted,undefined);
  await button('Review credential request').click();
  await expect(review).toContainText('Storage consent');
  await page.evaluate(()=>window.clearHolder());
  await expect(review).toHaveCount(0);
  assert.equal(signatures.length,0);
  await show();
  await button('Review membership acceptance').click();
  await button('Approve this disclosure').click();
  await expect(page.getByRole('status')).toContainText('Acceptance sent');
  assert.equal(accepted.wrapper,boundMembershipWrapper(plan,accepted.signature));
  await button('Review credential request').click();
  await expect(review).toContainText(issuer);
  assert.equal(signatures.length,1);
  await button('Approve this disclosure').click();
  await expect(page.getByRole('status')).toContainText('Ask');
  assert.deepEqual(await page.evaluate(()=>window.commands),[{toolId:'credential.request',args:{org,credentialType:'OrganizationMember'}}]);
  assert.equal(consent.envelope.wrapper,boundMembershipWrapper(plan,consent.envelope.signature));
  assert.notEqual(consent.releaseDigest,accepted.releaseDigest);
  await button('Check membership').click();
  await page.getByLabel('Private pairing code').fill(digest());
  await button('Review introduction').click();
  await expect(review).toContainText(workshopDid);
  assert.equal(signatures.length,3);
  const [intro] = await Promise.all([page.waitForEvent('download'),button('Approve this disclosure').click()]);
  const pairing = JSON.parse(await readFile(await intro.path(),'utf8'));
  assert.deepEqual(Object.keys(pairing).sort(),['introduction','wrapper']);
  assert.equal(parseErc6492Signature(pairing.wrapper).data,factoryCalldata);
  const request = encodeAccountObject(await secureAccountBody('ApRequestV1',accountRequestBody({agreement:rules,
    holder,issuer,'verifier':workshopDid,channelBinding,definitionDigest:pins.definitionDigest,purpose:'workshop-admission',
    retentionSeconds:0,onwardSharing:false,now:now()}),agreementDigest,sign(workshop)));
  await page.getByLabel('Signed workshop request').setInputFiles({name:'request.json',mimeType:'application/json',
    buffer:Buffer.from(JSON.stringify({request,channelBinding}))});
  await expect(review).toContainText('full church membership credential');
  await expect(review).toContainText(workshopDid);
  assert.equal(signatures.length,4);
  assert.equal((await page.content()).includes(opening),false);
  assert.equal((await page.content()).includes(factoryCalldata),false);
  const [vp] = await Promise.all([page.waitForEvent('download'),button('Approve this disclosure').click()]);
  const answer = JSON.parse(await readFile(await vp.path(),'utf8'));
  assert.deepEqual(Object.keys(answer).sort(),['channelBinding','opening','presentation','request','wrapper']);
  assert.equal(answer.opening,opening);
  assert.equal(parseErc6492Signature(answer.wrapper).data,factoryCalldata);
  assert.notEqual(pairing.wrapper,answer.wrapper);
  assert.deepEqual(calls,['draft','draft','decide','check','introduce','review','approve','present']);
  assert.equal(signatures.length,5);
  assert.deepEqual(errors,[]);
});
