// The local driver is the only HTTP listener. It exercises private RPC, SQLite and independent publication and delivery alarms.
// Time spent waiting for an alarm here is local scheduling evidence only. The batch station is synthetic.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';

const local = createRequire(import.meta.url);
const runtime = createRequire(local.resolve('wrangler'));
const { Miniflare } = runtime('miniflare');
const { buildSync } = runtime('esbuild');
const hash = (n: number) => accountDigest({ n });

it('hosts the private bindings and runs empty and filled slots plus a separate private delivery retry', async () => {
  const bundle = buildSync({
    entryPoints: [fileURLToPath(new URL('../src/organization-member-worker.ts', import.meta.url))],
    bundle: true, write: false, external: ['cloudflare:*', 'node:*'], format: 'esm', platform: 'browser',
  }).outputFiles[0].text;
  const now = Math.floor(Date.now() / 1000);
  const org = '0x' + '2'.repeat(40), agreementDigest = hash(1);
  const pilot = { type: 'ap.organization-member-pilot.v1', profile: 'ap-account-v1', chainId: 31337, org, agreementDigest,
    definitionDigest: hash(2), policyDigest: hash(3), termsContext: 'urn:pilot', maxHeadAgeSeconds: 15,
    maxAnchorDelaySeconds: 40, validFrom: now + 3, validUntil: now + 120, participants: [hash(4)] };
  const schedule = { agreementDigest, firstSlot: now + 5, intervalSeconds: 4, maxAnchorDelaySeconds: 3,
    maxCredentialDelaySeconds: 40, treeDepth: 2 };
  const job = { reservation: hash(5), bindingDigest: hash(6), commitment: hash(7), agreementDigest,
    credentialValidFrom: now, credentialValidUntil: now + 60 };
  const source = { name: 'private', modules: true, script: bundle,
    bindings: { ORGANIZATION_MEMBER_AUTO_DELIVERY: 'enabled', ORGANIZATION_MEMBER_PILOT: JSON.stringify(pilot), ORGANIZATION_MEMBER_SCHEDULE: JSON.stringify(schedule) },
    durableObjects: Object.fromEntries(Object.entries({
      DELIVERIES: 'MembershipDeliveryDO', APPROVALS: 'MembershipApprovalDO', DECISIONS: 'MembershipDecisionDO', SIGNATURES: 'MembershipSigningDO', SCHEDULE: 'MembershipClockDO',
    }).map(([k, className]) => [k, { className, useSQLite: true }])),
    serviceBindings: { HOME_MEMBERSHIP_DELIVERY: 'station', PRIVATE_BATCHES: 'station', HOLDER_OBSERVER: 'station' },
  };
  const name = 'organization-member:31337:' + org + ':' + agreementDigest;
  const driver = { name: 'driver', modules: true,
    serviceBindings: { STATION: 'station', ...Object.fromEntries(['DeliveryRelease', 'Maintenance', 'Authority', 'Signer', 'Holder'].map(k =>
      [k, { name: 'private', entrypoint: 'Membership' + k }])) },
    durableObjects: { CLOCK: { className: 'MembershipClockDO', scriptName: 'private', useSQLite: true } },
    bindings: { NAME: name, JOB: JSON.stringify(job) },
    script: `export default { async fetch(req, env) {
      const clock = env.CLOCK.getByName(env.NAME), job = JSON.parse(env.JOB);
      if (new URL(req.url).pathname === '/start') {
        await env.Maintenance.arm();
        await env.Maintenance.withdrawApproval(job.reservation);
        await env.Maintenance.withdrawConsent(job.commitment,1);
        return Response.json([await env.Authority.observe({}), await env.Holder.consent(job.commitment),
          await env.Signer.signOnce({})]);
      }
      if (new URL(req.url).pathname === '/stats') return Response.json(await env.STATION.stats());
      if (new URL(req.url).pathname === '/unknown') return Response.json([
        await env.DeliveryRelease.release(job), await env.DeliveryRelease.current(job)]);
      if (new URL(req.url).pathname === '/enqueue') return Response.json(await clock.enqueue(job));
      return Response.json(await clock.receipt(job));
    }}`,
  };
  const station = { name: 'station', modules: true,
    bindings: { FIRST: String(schedule.firstSlot), ONE: hash(8), TWO: hash(9) },
    script: `import {WorkerEntrypoint} from 'cloudflare:workers';
      const history = new Map(), attempts = [];
      export default class FakeStation extends WorkerEntrypoint {
        async stats() { return attempts }
        async deliver(ref) {
          attempts.push(ref);
          return attempts.length === 1 ? 'retry' : 'delivered';
        }
        async stage(d) {
          const first = d.slot === Number(this.env.FIRST);
          if (d.jobs.length !== (first ? 0 : 1) || !first && d.previousDigest !== this.env.ONE) throw Error('Wrong batch');
          return {...d,anchorDigest:first ? this.env.ONE : this.env.TWO};
        }
        async observe(slot) {return history.get(slot) || 'absent'}
        async submitOnce(a) {
          if (history.has(a.slot) || Object.keys(a).length !== 4) throw Error('Invalid publication');
          history.set(a.slot, {...a, includedAt:Math.floor(Date.now()/1000)});
        }
      }`,
  };
  const outbound: string[] = [];
  const mf = new Miniflare({ workers: [driver, source, station].map(w => ({
    ...w, compatibilityDate: '2026-05-18', compatibilityFlags: ['nodejs_compat'],
    outboundService(req: Request) { outbound.push(req.url); return new Response('', { status: 403 }); },
  })) });
  const call = async (path: string) => {
    const r = await mf.dispatchFetch('https://driver.test/' + path);
    if (!r.ok) throw Error((await r.text()).slice(0, 360));
    return r.json();
  };
  try {
    // Arm the clock before the cohort opens. The clock must check the interval again at intake.
    expect(await call('start')).toEqual([null, null, 'refused']);
    expect(await call('unknown')).toEqual([null, false]);
    // A job arriving one second after slot one belongs to the next slot, independent of alarm jitter.
    await new Promise(resolve => setTimeout(resolve, (schedule.firstSlot + 1) * 1000 - Date.now()));
    expect(await call('enqueue')).toBe(true);
    expect(await call('receipt')).toEqual({ state: 'queued' });
    expect(await call('stats')).toEqual([]);
    await expect.poll(async () => (await call('receipt')).state, { interval: 150, timeout: 7500 }).toBe('published');
    expect(await call('receipt')).toMatchObject({ slot: schedule.firstSlot + schedule.intervalSeconds, anchorDigest: hash(9) });
    const ref = { reservation: job.reservation, bindingDigest: job.bindingDigest, agreementDigest };
    await expect.poll(() => call('stats'), { interval: 150, timeout: 5000 }).toEqual([ref, ref]);
    expect(outbound).toEqual([]);
  } finally { await mf.dispose(); }
}, 25000);
