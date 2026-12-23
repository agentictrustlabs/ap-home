// Studio's local Spec 462 integration. Test code only. Production code never
// imports fixtures or accepts candidate module paths. Use disposable identities,
// an in-memory vault and a sponsor whose response is lost after its first debit.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { FEDERATED_HOME, type JourneyAction, type JourneyView } from '../src/federated-credentials.js';
import { federatedHome } from '../src/federated-home-bindings.js';

interface Roots { coreRoot: string; studioRoot: string; federationRoot: string }
export interface HomeJourneyReport {
  email: 'valid'; name: 'valid'; connected: true; unauthorizedRefused: true;
  settlements: 1; reconciliations: 2; suspension: 'suspended'; reinstatement: 'valid';
  revocation: 'revoked'; ownerLost: 'unknown'; grantLost: 'unknown'; privateDataRedacted: true;
}
function service(handler: (path: string, body: Record<string, any>) => Promise<unknown>) {
  return { async fetch(req: Request) {
    assert.equal(req.redirect, 'manual');
    return Response.json(await handler(new URL(req.url).pathname, await req.json() as Record<string, any>));
  } };
}
export async function runHomeJourney({coreRoot, studioRoot, federationRoot}: Roots): Promise<HomeJourneyReport> {
  const path = resolve(federationRoot, 'packages/federated-email/test/real-core.mts');
  const { coreFixture } = await import(pathToFileURL(path).href);
  const f = await coreFixture(coreRoot, studioRoot);
  try {
    const { subject, estate, origin, audience, request, holder, mailboxVersion } = f.request;
    const { name, operationId } = f.name;
    const session = 'synthetic-credential-session';
    const mailbox = 'one@example.invalid';
    const account = (x: string) => 'eip155:1:0x' + x.repeat(40);
    const quote = { operationId, subject, name, payer: account('7'), beneficiary: account('6'), audience: account('5'),
      rule: 'mailbox-control', price: '10000000', expiresAt: f.state.time + 60_000 };
    const predicate = { purpose: 'name.register', audience: quote.audience, claim: 'mailboxVerified', retention: 'none' };
    let allowed = false, presentations = 0, settlements = 0, reconciliations = 0, sends = 0;
    let data: any = null;
    const vault = {
      async read(type: string) { assert.equal(type, FEDERATED_HOME); return structuredClone(data); },
      async write(type: string, value: any) {
        assert.equal(type, FEDERATED_HOME);
        assert.equal(value.revision, (data?.revision ?? 0) + 1);
        data = structuredClone(value);
      },
    };
    const env = {
      FEDERATED_CREDENTIALS_PROFILE: JSON.stringify({ audience, profiles: f.config.profiles }),
      FEDERATED_PROTECTED_NAMING: 'true',
      FEDERATED_ISSUERS: f.binding, FEDERATED_RECEIPTS: f.connect,
      FEDERATED_TRUST: service(async (path, b) => {
        if (path === '/facet') return f.readers.resolveFacet(b.keyId, b.context);
        if (path === '/status') return { jwt: await f.readers.fetchStatusList(b.url) };
        if (path === '/grant') return f.readers.resolveProtectedRole(b.type, b.query);
        if (path === '/owner') return { verified: await f.readers.verifyOwner(b) };
        throw Error('unexpected trust query');
      }),
      FEDERATED_HOLDER: service(async (path, b) => {
        if (b.session !== session || b.scope.subject !== subject || b.scope.origin !== origin ||
            b.scope.estate !== estate || b.scope.audience !== audience) throw Error('wrong holder binding');
        if (path === '/open' && b.email === mailbox) return { request, holder, mailboxVersion };
        if (path === '/proof') {
          const op = b.scope.operation;
          if (op === 'send') sends++;
          if (b.scope.purpose === 'email.connect') assert.deepEqual(b.scope.connection, { request, holder, mailboxVersion });
          else assert.equal(b.scope.operationId, operationId);
          return { proof: op }; // The in-memory issuer's synthetic authorizer.
        }
        assert.deepEqual(b.request, predicate);
        assert.deepEqual(b.quote, quote);
        if (path === '/authorize') return { authorized: allowed };
        if (path === '/present' && allowed && b.offer.credential === data.EmailVerified.held.credential) {
          presentations++;
          return { proof: 'private-holder-predicate' };
        }
        throw Error('unapproved presentation');
      }),
      FEDERATED_SPONSOR: service(async (path, b) => {
        if (path === '/quote' && b.name === name && b.scope.subject === subject) return quote;
        if (path === '/settle') {
          assert.deepEqual(b, { quote, proof: 'private-holder-predicate' });
          settlements++;
          throw Error('settlement_response_lost');
        }
        if (path === '/reconcile') {
          assert.deepEqual(b, { quote });
          reconciliations++;
          return { state: reconciliations === 1 ? 'pending' : 'settled', operationId };
        }
        throw Error('unexpected settlement');
      }),
    };
    const views: JourneyView[] = [];
    // Construct a fresh handler for each action. No process-local checkpoint.
    async function act(action: JourneyAction) {
      const view = await federatedHome(env, { subject, estate, origin }, session, vault, f.config.now).act(action);
      views.push(view);
      return view;
    }
    assert.equal((await act({ action: 'send', email: mailbox })).connection, 'code');
    const offered = await act({ action: 'confirm', code: f.state.code });
    assert.equal(offered.email, 'offered');
    assert.equal(offered.connected, false);
    await assert.rejects(act({ action: 'confirm', code: f.state.code }), /credential_action_refused/);
    assert.equal((await act({ action: 'connect' })).connected, true);
    const { email } = await act({ action: 'accept', type: 'EmailVerified' });
    assert.equal(email, 'valid');
    assert.equal((await act({ action: 'disconnect' })).email, 'valid');
    const { connected } = await act({ action: 'connect' });
    assert.equal(connected, true);
    assert.equal(sends, 1);
    await act({ action: 'quote', name });
    const buy = { action: 'purchase', operationId, consent: true } as const;
    await assert.rejects(act(buy), /credential_action_refused/);
    assert.equal(presentations, 0);
    assert.equal(settlements, 0);
    allowed = true;
    await assert.rejects(act(buy), /settlement_response_lost/);
    await assert.rejects(act(buy), /credential_action_refused/);
    await assert.rejects(act({ action: 'quote', name: 'another.me' }), /credential_action_refused/);
    assert.equal((await act({ action: 'reconcile' })).purchase?.state, 'pending');
    assert.equal((await act({ action: 'reconcile' })).name, 'offered');
    const badges = await act({ action: 'accept', type: 'NameRegistered' });
    assert.equal(badges.name, 'valid');
    assert.equal(badges.email, 'valid');
    await act({ action: 'reconcile' });
    assert.equal(presentations, 1);
    assert.equal(Number(settlements), 1);
    assert.equal(reconciliations, 2);
    f.controls.current = false;
    const ownerLost = (await act({ action: 'status' })).name;
    assert.equal(ownerLost, 'unknown');
    f.controls.current = true;
    f.controls.granted = false;
    const grantLost = (await act({ action: 'status' })).email;
    assert.equal(grantLost, 'unknown');
    f.controls.granted = true;
    f.mail.state.status = 'suspended';
    const suspension = (await act({ action: 'status' })).email;
    assert.equal(suspension, 'suspended');
    f.mail.state.status = 'valid';
    const reinstatement = (await act({ action: 'status' })).email;
    assert.equal(reinstatement, 'valid');
    f.mail.state.status = 'revoked';
    const revocation = (await act({ action: 'status' })).email;
    assert.equal(revocation, 'revoked');
    const serialized = JSON.stringify(views);
    for (const secret of [session, mailbox, request, holder, mailboxVersion, data.connection.challenge,
      data.connection.receiptRef, data.EmailVerified.held.credential, data.NameRegistered.held.credential, 'private-holder-predicate'])
      assert.ok(!serialized.includes(secret), 'unexpected private field in Home display');
    for (const secret of [session, mailbox, f.state.code]) {
      const quoted = JSON.stringify(secret);
      assert.ok(!serialized.includes(quoted) && !JSON.stringify(data).includes(quoted), 'unexpected private input retained');
    }
    return { email, name: badges.name, connected, unauthorizedRefused: true, settlements: 1, reconciliations,
      suspension, reinstatement, revocation, ownerLost, grantLost, privateDataRedacted: true };
  } finally { f.db.close(); }
}

/** Optional W3 compatibility gate against the exact Core candidate. The estate
 * payment route also has its own offline transaction and scope tests. */
export async function runHomeBadgeGate({coreRoot}: Pick<Roots, 'coreRoot'>): Promise<{
  accredited: true; replayRefused: true; recipientRefused: true; suspensionRefused: true; wrongScopeRefused: true;
}> {
  const { createOpenBadgeGateBinding, consumedBadge } = await import('../../home/server/_lib/open-badge-gate.js');
  const load = (file: string) => import(pathToFileURL(resolve(coreRoot, file)).href);
  const { makeBadgeGateFixture } = await load('packages/issuer-trust/test/unit/open-badge-fixture.ts');
  const { evaluateOpenBadgeGate } = await load('packages/issuer-trust/dist/index.js');
  async function create(authorized = true) {
    const f = await makeBadgeGateFixture(authorized);
    const { subject, audience, requestDigest, policy, now, credential } = f.input;
    const { recipient, ...readers } = f.input.readers;
    const question = { subject, audience, requestDigest, policy, now, presentationRef: crypto.randomUUID() };
    let current = recipient;
    const bound = createOpenBadgeGateBinding({
      audience, policy, now: () => now, readers, evaluateOpenBadgeGate,
      readAuthorizedPresentation: async () => ({ ...question, credential, recipient: current }),
    });
    return { ...f, use: () => consumedBadge(bound, question, () => now, now + 30),
      substitute: () => { current = 'urn:ap:recipient:other'; } };
  }
  const accepted = await create();
  assert.equal(await accepted.use(), true);
  assert.equal(accepted.spent(), true);
  assert.equal(await accepted.use(), false);
  const wrong = await create();
  wrong.substitute();
  assert.equal(await wrong.use(), false);
  assert.equal(wrong.spent(), false);
  const suspended = await create();
  suspended.suspend();
  assert.equal(await suspended.use(), false);
  assert.equal(suspended.spent(), false);
  const scope = await create(false);
  assert.equal(await scope.use(), false);
  assert.equal(scope.spent(), false);
  return { accredited: true, replayRefused: true, recipientRefused: true, suspensionRefused: true, wrongScopeRefused: true };
}
