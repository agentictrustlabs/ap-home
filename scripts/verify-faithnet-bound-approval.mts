// Spec 450 M6, M8 and M9. One approved read grant on one private synthetic Library document.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { hashDelegation, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';
import { getDeployments } from '@agenticprimitives/contracts/deployments';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { isAddress, type Hex } from 'viem';
import { gateMandateCaveats } from './lib/mandate-caveats.mts';
import { fixtureAccount, homeHeaders, home, manager, chainId, post } from './lib/faithnet-demo-grant.mts';

const owner = await fixtureAccount('dave');
const headers = await homeHeaders(owner);
const chain = getDeployments('faithchain');
assert.ok(chain.chainId === chainId && chain.delegationManager.toLowerCase() === manager.toLowerCase());
if (!('digestBindingEnforcer' in chain && typeof chain.digestBindingEnforcer === 'string' && isAddress(chain.digestBindingEnforcer) &&
  'payloadClassesEnforcer' in chain && typeof chain.payloadClassesEnforcer === 'string' && isAddress(chain.payloadClassesEnforcer))) throw new Error('Faithchain mandate enforcers unavailable');
const enforcers = { timestamp: chain.timestampEnforcer, allowedTargets: chain.allowedTargetsEnforcer, allowedMethods: chain.allowedMethodsEnforcer,
  value: chain.valueEnforcer, digestBinding: chain.digestBindingEnforcer, payloadClasses: chain.payloadClassesEnforcer };
async function ask(body: object) {
  const r = await post(home + '/a2a/harness/ask', { session: owner.token, addressee: owner.actor, ...body }, headers);
  return { status: r.status, data: await r.json() };
}
const once = (toolId: string, args: object, message: string) => ask({ message, plan: { steps: [{ id: 's0', toolId, args }] } });
const id = 'aims-' + randomUUID();
const filename = id + '.md';
const saved = await once('library.file.save', { id, name: filename, kind: 'md', text: 'Disposable Faithnet AIMS evidence fixture.', accessPolicy: 'private' }, 'Save ' + filename + ' privately to my Library');
const file = saved.data.reply?.result;
assert.ok(file?.saved && file.file?.id === id && file.effectiveAccessPolicy === 'private', 'fixture save ' + saved.status + ' ' + saved.data.reply?.kind + ' ' + (file?.refused ?? saved.data.reply?.error ?? ''));
const delegate = privateKeyToAccount(generatePrivateKey()).address; // no one retains the key. The grant covers only this synthetic file.
const tool = 'library.grant.issue';
const args = { id, delegate, validDays: 1 };
const first = await once(tool, args, 'Grant a one-day read of private audit fixture ' + id + ' to ' + delegate);
let proposal = first.data.reply;
assert.ok(first.status === 200 && proposal?.kind === 'authority_required', 'expected a mandate request, got ' + first.status + ' ' + proposal?.kind);
assert.equal(proposal.delegator.toLowerCase(), owner.actor);
assert.ok(proposal.alsoApprove?.length === 1 && proposal.alsoApprove[0].purpose.includes(id));
let grantDigest = proposal.alsoApprove[0].digest;
assert.match(grantDigest, /^0x[a-f0-9]{64}$/);
const runRef = proposal.runRef;
assert.ok(typeof runRef === 'string' && runRef.length > 0);
const rows = async () => {
  const listed = await once('library.grants.list', { id, delegate }, 'List my read grants for the named audit fixture ' + id);
  const result = listed.data.reply?.results?.find((step: {toolId: string}) => step.toolId === 'library.grants.list')?.result ?? listed.data.reply?.result;
  assert.ok(!result?.refused && result?.owner?.toLowerCase() === owner.actor && Array.isArray(result?.grants), 'expected a private grant ledger for the named fixture');
  return result.grants;
};
assert.equal((await rows()).length, 0);
const clicked = await ask({ runRef, supplied: [{ stepRef: 's0', data: { keep: 'yes' } }] });
const parked = clicked.data.reply;
assert.ok(parked?.kind === 'authority_required', 'unsigned confirmation outcome ' + clicked.status + ' ' + parked?.kind + ' ' + (clicked.data.error ?? ''));
assert.ok(parked.runRef === runRef && parked.delegator.toLowerCase() === owner.actor && parked.alsoApprove?.length === 1 && parked.alsoApprove[0].purpose.includes(id));
assert.equal(parked.requirement.planDigest, proposal.requirement.planDigest);
proposal = parked;
grantDigest = proposal.alsoApprove[0].digest;
assert.match(grantDigest, /^0x[a-f0-9]{64}$/);
console.log('unsigned confirmation parked at ' + runRef);
assert.equal((await rows()).length, 0);
const mandate: Delegation = { delegator: proposal.delegator, delegate: proposal.delegate, authority: ROOT_AUTHORITY,
  caveats: gateMandateCaveats(proposal.requirement, enforcers), salt: BigInt('0x' + randomBytes(16).toString('hex')), signature: '0x' };
const mandateDigest = hashDelegation(mandate, chainId, manager);
const sign = async (digest: Hex) => {
  const result = await post(home + '/connect/persona-sign', { digest }, { authorization: headers.authorization });
  const signed = await result.json();
  assert.ok(result.ok && typeof signed.signature === 'string');
  return signed.signature as Hex;
};
// The ordinary Home flow verifies both signatures. Each is over the exact digest presented in the ceremony.
mandate.signature = await sign(mandateDigest);
const resumed = await ask({ runRef, presented: { ...mandate, salt: String(mandate.salt) } });
const prompt = resumed.data.reply?.prompt;
console.log('signed mandate resume ' + resumed.status + ' ' + resumed.data.reply?.kind);
assert.ok(resumed.data.reply?.kind === 'prompt' && prompt?.kind === 'signature' && prompt.digest === grantDigest, 'expected the document grant signature challenge, got ' + resumed.data.reply?.kind);
assert.equal((await rows()).length, 0);
assert.equal(prompt.signer?.toLowerCase(), owner.actor);
assert.equal(prompt.payload?.delegate?.toLowerCase(), delegate.toLowerCase());
assert.deepEqual(prompt.payload?.scope, { id });
assert.deepEqual(prompt.payload?.resources, ['vault:content.artifact.' + id]);
const finalTurn = { runRef, supplied: [{ stepRef: prompt.stepRef, signature: { digest: grantDigest, signer: owner.actor, signature: await sign(grantDigest) } }] };
const completed = await ask(finalTurn);
const reply = completed.data.reply;
const result = reply?.result;
assert.ok(reply?.kind === 'done' && result?.issued && result.delegationHash === grantDigest, 'grant completion ' + reply?.kind + ' ' + (result?.refused ?? reply?.error ?? ''));
assert.ok(result.grant.delegate.toLowerCase() === delegate.toLowerCase() && result.grant.delegator.toLowerCase() === owner.actor && result.recordedOn?.id === id);
assert.deepEqual(result.resources, ['vault:content.artifact.' + id]);
const event = reply.receipts?.find((r: {toolId?: string}) => r.toolId === tool);
assert.ok(event?.status === 'executed' && event.authority?.decision?.decision === 'allow', 'executing turn lacks native authority verification');
assert.deepEqual((await rows()).map((row: { delegationHash: string }) => row.delegationHash), [grantDigest]);
const repeat = await ask(finalTurn);
assert.ok(repeat.status === 404 && repeat.data.ok === false && /no such run to resume/i.test(repeat.data.error) ||
  repeat.status === 200 && repeat.data.reply?.kind === 'done' && repeat.data.reply.result?.delegationHash === grantDigest, 'unexpected retry outcome ' + repeat.status);
assert.deepEqual((await rows()).map((row: { delegationHash: string }) => row.delegationHash), [grantDigest]);
console.log(JSON.stringify({ chainId, holder: owner.handle, tool, runRef, document: id, mandateDigest, grantDigest,
  unsignedConfirmation: 'parked', signedGrant: 'recorded', authorizedOnResume: true, grantsBefore: 0, grantsAfter: 1, grantsAfterRetry: 1, signedRetryStatus: repeat.status }));
console.log('✓ verify-faithnet-bound-approval · unsigned confirmation parked, signed mandate and document approval verified on resume, one grant after retry');
