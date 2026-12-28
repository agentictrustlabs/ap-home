import { PersonalSettings } from '../../../src/components/portal/AgentHome';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';

// The ordinary portal opens the first entry of its Settings pane. Personal
// Home renders its own preferences at this URL, inside the guarded layout.
export default async function SettingsIndex() {
  if ((await cookies()).has('__Host-ap-private')) return <PersonalSettings />;
  redirect('/profile');
}
