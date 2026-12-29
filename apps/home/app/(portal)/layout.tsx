import { initialSignInOptions } from '../_lib/entry-options';
import { cookies, headers } from 'next/headers';
import type { ReactNode } from 'react';
import PortalLayout from './PortalLayout';

// A routing hint only. The browser must confirm the session against the gate.
// Do not send the cookie value, or prop-drill a reserved identity into SessionProvider.
export default async function Layout({ children }: { children: ReactNode }) {
  const privateView = (await cookies()).has('__Host-ap-private');
  const initialOptions = privateView ? undefined : initialSignInOptions(await headers());
  return <PortalLayout privateView={privateView} initialOptions={initialOptions}>{children}</PortalLayout>;
}
