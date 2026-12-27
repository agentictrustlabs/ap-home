'use client';
import { useState } from 'react';
import { stepUpToAgent } from '../../connect-client';
import { useSession } from '../../context/session';
import { Row, Stack } from '../shared/ui';
import { Button } from '../../ui';

// Spec 422 §3.4. Re-open the same agent session using an existing custodian.
// The caller can re-read state with the new token. Never replay an action here.
export function ConfirmSession({ action }: { action: string }) {
  const { session, openSession } = useSession();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const run = async (method: 'passkey' | 'wallet') => {
    if (!session || busy) return;
    setBusy(true);
    setMessage('');
    try {
      const out = await stepUpToAgent(method, session.token);
      if (!out.ok || !await openSession(out.token, method, false)) {
        setMessage('Could not confirm this sign-in. Use a passkey or wallet already linked to this Home.');
      }
    } catch {
      setMessage('Confirmation did not complete. You can try again.');
    } finally { setBusy(false); }
  };
  return (
    <Stack gap={0.5}>
      <p className="ui-note" style={{ margin: 0 }}>To {action}, confirm with a passkey or wallet that can sign for this Home.</p>
      <Row gap={0.5}>
        <Button variant="primary" disabled={busy} onClick={() => void run('passkey')}>Confirm with passkey</Button>
        <Button disabled={busy} onClick={() => void run('wallet')}>Confirm with wallet</Button>
      </Row>
      <div role="status">{busy ? 'Confirming…' : message}</div>
    </Stack>
  );
}
