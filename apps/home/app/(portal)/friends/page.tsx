'use client';
import { withPersonalSection } from '../../../src/components/portal/AgentHome';
// Friends (spec 401) — two-way relationships: you add someone, they accept, and you are friends.
import { SectionShell } from '../../../src/components/portal/SectionShell';
import { FriendsPanel } from '../../../src/components/portal/FriendsPanel';
import { OwnList } from '../../../src/components/portal/OwnList';
import { useSession } from '../../../src/context/session';

function FriendsPage() {
  const { reserved } = useSession();
  return (<>
    <SectionShell
      title="Friends"
      description="People you’re connected with. You become friends when you both say yes."
    >
      {reserved
        ? <p className="manage-card-blurb">Friendships need both people to sign, so they open when your account is deployed. Your address book below works now.</p>
        : <FriendsPanel />}
    </SectionShell>
    {/* Spec 473: what the person wrote down about someone. It grants nothing and is not a friendship. */}
    <SectionShell title="Address book" description="People you wrote down. Your own notes: nobody is told, and an entry is never proof of who someone is.">
      <OwnList kind="entry" heading="Entries" emptyWords="Nobody written down yet." />
    </SectionShell>
  </>);
}

export default withPersonalSection('contact', FriendsPage);
