'use client';
// Settings → Identity & presence → Profile (spec 348 §2.3) — the person's own profile, VAULT DATA ONLY.
//
// The identity rows that used to sit under this heading (handle, Smart Agent address, community, access
// level) have moved to the user menu's "Your profile": they are not vault data, they are not editable
// here, and the handle is owned by Naming. Keeping them under "Profile" taught that identity is profile
// data, which is the confusion ADR-0010 exists to prevent.
import { useSession } from '../../../src/context/session';
import { SectionShell } from '../../../src/components/portal/SectionShell';
import { PersonalInfoPanel } from '../../../src/components/portal/settings/PersonalInfoPanel';
import { GoogleSignInPanel } from '../../../src/components/portal/settings/GoogleSignInPanel';

export default function ProfilePage() {
  const { agentAddress, reserved } = useSession();
  return (
    <SectionShell
      title="Profile"
      description={reserved
        ? "Your personal details stay in your agent’s vault. Editing them leaves your sign-in and public name unchanged."
        : "Who you are, held in your own vault. Private by default — shared only through a delegation you issue."}
    >
      <PersonalInfoPanel key={reserved ? 'reserved-' + reserved.agent : agentAddress} agentAddress={agentAddress ?? null} />
      {/* spec 422 §0: this panel's one action makes a NEW home for the Google account (a new C_sub, a new address —
          spec 235 §5b). It is not a credential change and never belonged under Security; it renders only for a
          Google session. */}
      {!reserved && <GoogleSignInPanel />}
    </SectionShell>
  );
}
