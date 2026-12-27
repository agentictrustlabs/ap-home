import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsUnseal } from './kms.mts';
import { hostedVault, type KmsState } from './kms.mts';
import { loadTown } from './town.mts';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, copyFileSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('egress opens when a key the step creates is missing — the home gate included', () => {
  const st = { tenant: true, callers: [], keys: { 'e-relay': 'a', 'e-interactions-session': 'b' } };
  assert.equal(needsUnseal(st, 'e'), false, 'the default pair exists');
  assert.equal(needsUnseal(st, 'e', ['home-gate']), true, 'fr-estate-7: the home-gate key is missing, so creating it must unseal');
  assert.equal(needsUnseal({ ...st, keys: { ...st.keys, 'e-home-gate': 'c' } }, 'e', ['home-gate']), false);
  assert.equal(needsUnseal({ ...st, tenant: false }, 'e', ['home-gate']), true);
});

test('a busy VM (another run-command) is waited out; any other error is not', async () => {
  const { retryWhileBusy } = await import('./kms.mts');
  let n = 0; const waits: number[] = [];
  const busy = Object.assign(new Error('Command failed: az vm run-command'), { stderr: 'ERROR: (Conflict) Run command extension execution is in progress. Please wait for completion before invoking a run command.' });
  const run = retryWhileBusy((x: string) => { if (++n < 3) throw busy; return `ok ${x}`; }, { waitMs: 7, sleep: (ms) => waits.push(ms) });
  assert.equal(run('a'), 'ok a'); assert.deepEqual(waits, [7, 7]);
  const other = retryWhileBusy(() => { throw new Error('no such tenant'); }, { sleep: () => assert.fail('must not wait') });
  assert.throws(() => other(), /no such tenant/);
  const forever = retryWhileBusy(() => { throw busy; }, { tries: 3, waitMs: 1, sleep: () => {} });
  assert.throws(() => forever(), /run-command/);
});

const ownerLabel = 'estate-' + 'a'.repeat(32);
function simulatedVault() {
  const k = { ...loadTown('faithchain').kms, envFile:'/dev/null' };
  assert.ok(k.egress);
  const state: KmsState = {tenant:false,callers:[],keys:{}};
  const scripts: string[] = [], network: string[] = [];
  const az = (args:string[])=>{network.push(args.join(' '));return '';};
  const run = (script:string, opts?:{secret?:boolean})=>{
    scripts.push(script);
    if (script.includes('EGRESS')) return 'EGRESS 200';
    if (script.includes(' status ')) return 'KMS '+JSON.stringify(state);
    assert.equal(opts?.secret,true);
    assert.doesNotMatch(script,/mint-token/);
    // Check that each batch can actually execute, with a harmless local command.
    const out=execFileSync('sh',['-c',script.replaceAll('akcs operator','echo operator')],{encoding:'utf8'});
    if(script.includes('create-tenant')) { state.tenant=true; state.label=ownerLabel; }
    for(const m of script.matchAll(/bind-caller .*?--subject (\S+)/g)) state.callers.push(m[1]!);
    if(script.includes('--profile estate-runtime')) state.runtime={callerId:'11111111-1111-1111-1111-111111111111',signingPurposes:k.runtimeSigningPurposes.split(',')};
    for(const m of script.matchAll(/create-key .*?--name (\S+)/g)) {
      assert.equal(state.keys[m[1]!],undefined,'never create an existing key');
      state.keys[m[1]!]=m[1]+'-key';
    }
    return out;
  };
  const build=()=>hostedVault(az,run,k,'ap2-estate',ownerLabel);
  return {k,az,run,build,scripts,network,state};
}
test('one window, verified sequential callers and three keys, no repeat writes on resume',()=>{
  const t=simulatedVault();
  const ids=t.build();
  assert.equal(t.network.filter(l=>l.includes('gateway create')).length,1);
  assert.ok(t.network.at(-1)?.includes('public-ip delete'));
  assert.equal(t.scripts.filter(s=>s.includes('AP_PROVISION_DONE')).length,3);
  assert.ok(t.scripts.length<=9);
  assert.equal(ids.homeGate,'ap2-estate-home-gate-key');
  t.network.length=0; t.scripts.length=0;
  assert.deepEqual(t.build(),ids);
  assert.equal(t.network.length,0);
  assert.ok(t.scripts.every(s=>s.includes(' status ')));
  delete t.state.keys['ap2-estate-interactions-session'];
  assert.deepEqual(t.build(),ids);
  assert.equal(t.network.filter(l=>l.includes('gateway create')).length,1);
});
test('an interrupted batch closes the window, and a stale runtime is checked on resume',()=>{
  const t=simulatedVault();
  assert.throws(()=>hostedVault(t.az,(s,o)=>s.includes('AP_PROVISION_DONE')?'unconfirmed':t.run(s,o),t.k,'ap2-estate',ownerLabel),/interrupted/);
  assert.ok(t.network.at(-1)?.includes('public-ip delete'));
  t.build();
  t.state.runtime!.signingPurposes=['RAW_32_BYTE_DIGEST'];
  t.network.length=0; t.scripts.length=0;
  t.build();
  assert.ok(t.scripts.some(s=>s.includes('apply-caller-profile')));
  assert.equal(t.network.length,0);
  t.state.runtime!.signingPurposes=null;
  assert.throws(t.build,/cannot confirm/);
});

test('bulk mode uses four writes with identical per-service settings, no secret in argv or output',()=>{
  const root=mkdtempSync(join(tmpdir(),'estate-bulk-'));
  try {
    mkdirSync(join(root,'scripts'));
    copyFileSync('scripts/set-estate-secrets.sh',join(root,'scripts/set-estate-secrets.sh'));
    const settings=['RPC_URL','A2A_MAC_SECRET','TOKEN_SECRET','GATEWAY_ASSERTION_SECRET','A2A_SESSION_SECRET'];
    const sample=settings.map(k=>k+"='sample $ value "+k+"'").join('\n')+'\n';
    writeFileSync(join(root,'.estate-example.local'),sample);
    writeFileSync(join(root,'pnpm'),`#!/usr/bin/env node
      const input=require('node:fs').readFileSync(0,'utf8');
      if(process.argv.join(' ').includes('sample')) process.exit(2);
      const file=process.argv.at(-1);
      const pairs=process.argv[5]==='bulk'? JSON.parse(input):{[process.argv[6]]:input};
      require('node:fs').appendFileSync('writes',JSON.stringify({file,pairs})+'\\n');
    `,{mode:0o700});
    const run=(...args:string[])=> {
      writeFileSync(join(root,'writes'),'');
      const output=execFileSync('bash',['scripts/set-estate-secrets.sh','example',...args],{
        cwd:root,env:{PATH:root+':'+process.env.PATH}, encoding:'utf8',stdio:'pipe',
      });
      assert.doesNotMatch(output,/sample/);
      const writes=readFileSync(join(root,'writes'),'utf8').trim().split('\n');
      const all=writes.flatMap(line=>{
        const {file,pairs}=JSON.parse(line);
        return Object.entries(pairs).map(([k,v])=>[file,k,v]);
      });
      return {count:writes.length,all};
    };
    const before=run();
    const after=run('--bulk');
    assert.equal(after.count,4);
    assert.ok(before.count>4);
    assert.deepEqual(after.all,before.all);
    writeFileSync(join(root,'.estate-example.local'),sample+'A2A_MASTER_PRIVATE_KEY=forbidden\n');
    assert.throws(()=>run('--bulk'),/Refusing local signing key/);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('hosted provisioning refuses a different request before any caller or key changes',()=>{
  const t=simulatedVault();
  t.state.tenant=true;
  t.state.label='estate-'+'b'.repeat(32);
  assert.throws(t.build,/did not confirm this estate request/);
  assert.ok(t.scripts.every(s=>!s.includes('AP_PROVISION_DONE')));
});
