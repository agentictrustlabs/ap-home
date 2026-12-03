// WHO ANSWERS A SIGNATURE PROMPT (aims-w2 review B1). Pure: the decision the Ask makes before it signs anything.
//
// The Home signs a prompt with the signed-in person's credential ONLY when the prompt names her (or names nobody, which
// means her). A prompt naming another account is never answered with her key under that account's label — the runtime
// would refuse it ("the approval did not verify against its approver"), and it would be a lie on the record. Instead:
//   · the estate's declared DEMO STEWARD (a development estate only — the Home's server decides that, and the probe
//     answers only there) is asked through /connect/demo-steward-approve, which signs with the steward persona's own key;
//   · anyone else: the Ask shows "waiting on <signer>" and offers no Sign button.
export type SignatureAction =
  | { kind: 'sign' }
  | { kind: 'demo-steward'; steward: string }
  | { kind: 'waiting'; signer: string };

const lc = (v: string | null | undefined) => String(v ?? '').toLowerCase();

export function signatureActionFor(prompt: { signer?: string | null }, me: string | null | undefined, demoSteward: string | null | undefined): SignatureAction {
  const signer = lc(prompt.signer) || lc(me);
  if (signer && signer === lc(me)) return { kind: 'sign' };
  if (signer && demoSteward && signer === lc(demoSteward)) return { kind: 'demo-steward', steward: signer };
  return { kind: 'waiting', signer };
}

/** The words the Ask shows once the demo steward has approved — plainly not hers. */
export const demoStewardApprovedWords = (steward: string): string =>
  `Approved by this development estate's demo steward (${steward}), not by you: your own approval counts only from an account with a passkey.`;
