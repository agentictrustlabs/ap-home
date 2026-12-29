'use client';
import { lazy, Suspense } from 'react';

// The portal gate only renders this page after verifying the session. Keep
// Today, managed agents and credential readers out of the sign-in download.
const HomeDashboard = lazy(() => import('./HomeDashboard'));

export default function HomePage() {
  return (
    <Suspense fallback={<p role="status">Opening Home…</p>}>
      <HomeDashboard />
    </Suspense>
  );
}
