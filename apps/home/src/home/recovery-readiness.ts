import { whitelabel } from '../whitelabel/config';
import type { CredentialSet } from './credentials';

// AgentAccount.custodianCount includes every passkey identity. The UI joins
// separate lists of external custodians and passkeys, so split them once.
export function splitCredentialCounts({ custodians, passkeys }: CredentialSet['counts']): CredentialSet['counts'] {
  if (!Number.isSafeInteger(custodians) || !Number.isSafeInteger(passkeys) || passkeys < 0 || custodians < passkeys) {
    throw new Error('Inconsistent on-chain credential counts');
  }
  return { custodians: custodians - passkeys, passkeys };
}

interface Readiness {
  custody: string;
  label: string;
  advice: string;
  enrollment?: { href: string; title: string };
}

export const testSpare = 'Keep your original credential and this session open. Test the spare in a separate browser and confirm it opens the same Home address before relying on it.';

export function recoveryReadiness({ counts, custodyMode, unknown }: Pick<CredentialSet, 'counts' | 'custodyMode' | 'unknown'>,
  methods: readonly string[] = whitelabel.services.devices ? whitelabel.onboarding.credentialMethods : [],
): Readiness {
  const total = counts.custodians + counts.passkeys;
  if (total === 0 || unknown.includes('custody mode') || ![0, 1, 2, 3].includes(custodyMode)) {
    return {
      custody: 'Unverified',
      label: 'Could not verify recovery options',
      advice: 'Keep your current sign-in. Check that this Home is deployed and retry the credential and policy checks before making changes.',
    };
  }
  if (custodyMode !== 0) {
    return {
      custody: 'Policy governed',
      label: 'Review the recovery policy',
      advice: 'Check who can approve recovery and what delays apply. This page cannot verify that enough trustees are available.',
    };
  }
  if (total === 1) {
    const hasPasskey = counts.passkeys === 1;
    if (!methods.includes(hasPasskey ? 'wallet' : 'passkey')) {
      return {
        custody: 'Self-governed',
        label: 'One signing credential · no spare registered',
        advice: 'Keep your original credential. This Home does not offer the suggested backup method at sign-in. Ask your Home operator about an independent sign-in method before adding a signer.',
      };
    }
    return {
      custody: 'Self-governed',
      label: 'One signing credential · no spare registered',
      advice: (hasPasskey
        ? 'A separate wallet can sign but may open a different Home. You can also use Add another device from your passkey session.'
        : 'Add a passkey you can use even if you lose access to your current sign-in provider. A linked email or phone alone cannot sign for you.') + ' ' + testSpare,
      enrollment: hasPasskey
        ? { href: '/security/sign-in#add-wallet', title: 'Add a wallet as a separate signer' }
        : { href: '/security/sign-in#add-passkey', title: 'Add a backup passkey' },
    };
  }
  return {
    custody: 'Self-governed',
    label: 'Multiple credentials · backup access unverified',
    advice: 'Two credentials can depend on the same device or account. Choose a spare you can use independently. ' + testSpare,
  };
}
