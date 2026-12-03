// aims-w2 review B1 (i): the Home signed EVERY signature prompt with the signed-in person's key while labelling it with the
// prompt's signer (`AskFlyout.tsx`, `signer = p.signer || agentAddress`). After the demo steward was provisioned the prompt
// named the steward, carried HER signature, and the runtime refused it — and it was a misattribution on the record. Now:
// her key signs only a prompt that names her (or nobody); the estate's demo steward is asked through its own route; anyone
// else is "waiting on <signer>" with no Sign button.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { signatureActionFor, demoStewardApprovedWords } from './signature-prompt';

const MAYA = '0x' + 'a'.repeat(40);
const STEWARD = '0x' + '5'.repeat(40);
const OTHER = '0x' + '7'.repeat(40);

describe('who answers a signature prompt (review B1)', () => {
  it('a prompt naming her — or naming nobody — is hers to sign', () => {
    expect(signatureActionFor({ signer: MAYA.toUpperCase().replace('0X', '0x') }, MAYA, STEWARD)).toEqual({ kind: 'sign' });
    expect(signatureActionFor({ signer: '' }, MAYA, null)).toEqual({ kind: 'sign' });
    expect(signatureActionFor({}, MAYA, null)).toEqual({ kind: 'sign' });
  });
  it('a prompt naming the estate\'s declared demo steward goes to the steward (development estates only: the probe is null elsewhere)', () => {
    expect(signatureActionFor({ signer: STEWARD }, MAYA, STEWARD)).toEqual({ kind: 'demo-steward', steward: STEWARD });
  });
  it('NEGATIVE TWIN: on an estate with no demo steward (production), a prompt naming the steward is WAITING — never signed with her key', () => {
    expect(signatureActionFor({ signer: STEWARD }, MAYA, null)).toEqual({ kind: 'waiting', signer: STEWARD });
  });
  it('NEGATIVE TWIN: a prompt naming any other account is WAITING', () => {
    expect(signatureActionFor({ signer: OTHER }, MAYA, STEWARD)).toEqual({ kind: 'waiting', signer: OTHER });
  });
  it('the words after a demo steward\'s approval say plainly it was not hers', () => {
    expect(demoStewardApprovedWords(STEWARD)).toMatch(/demo steward .*not by you/);
  });
  it('the flyout decides BEFORE it signs: waiting returns without signing; her key is labelled with her own address; no Sign button when waiting', () => {
    const src = readFileSync(new URL('../components/portal/ask/AskFlyout.tsx', import.meta.url), 'utf8');
    const branch = src.slice(src.indexOf("} else if (p.kind === 'signature') {"), src.indexOf("} else if (p.kind === 'effect-uncertain')"));
    const decide = branch.indexOf('signatureActionFor(p, agentAddress, demoSteward)');
    const waitingReturn = branch.indexOf("if (act.kind === 'waiting')");
    const herKey = branch.indexOf('signAs(agentAddress as Address)');
    expect(decide).toBeGreaterThan(0);
    expect(waitingReturn).toBeGreaterThan(decide);
    expect(herKey).toBeGreaterThan(waitingReturn);
    expect(branch).not.toMatch(/p\.signer \|\| \(agentAddress/); // the old misattribution
    expect(branch).toMatch(/askDemoStewardToApprove\(/);
    expect(src).toMatch(/!\(prompt\.kind === 'signature' && signAction\?\.kind === 'waiting'\) && <BusyButton/);
  });
});
