'use client';

import { useRef, useState } from 'react';
import { listAppGrants } from '../../lib/app-grants';
import { encryptGrant, MAX_FILE_BYTES, openGrant, restoreGrant, transferChoices } from '../../lib/app-grant-transfer';
import type { PortableGrant } from '../../lib/portable-grant-client';

function Permission({ grant }: { grant: PortableGrant }) {
  return <div>
    <strong>{grant.client.name}</strong> · {grant.restore.template === 'site-login' ? 'Sign in' : 'Ask your agent as you'} · expires {new Date(grant.until).toLocaleDateString()}
    <div style={{ overflowWrap: 'anywhere' }}>{grant.client.shared ? 'Several sites use this address. The site is unknown. ' : 'Delegate '}{grant.restore.delegation.delegate}</div>
  </div>;
}

const messages = {
  conflict: 'The permission list changed, is full or already contains this permission. Review your connected apps before retrying.',
  session: 'Sign in again with a credential that controls this account.',
  storage: 'This Home cannot save the permission safely. Keep your original copy.',
  refused: 'Home could not verify the permission. Check its status at the original Home.',
  saved: 'Permission restored for review and revocation. Confirm it in Connected before deleting your file and code.',
};

export function AppGrantTransfer({ token, person }: { token: string; person: string }) {
  const [choices, setChoices] = useState<PortableGrant[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [downloadCode, setDownloadCode] = useState('');
  const [preview, setPreview] = useState<PortableGrant | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const code = useRef<HTMLInputElement>(null);
  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try { await work(); }
    catch { setMessage('Could not complete the transfer. Keep your original permission and try again.'); }
    finally { setBusy(false); }
  };
  const review = () => run(async () => {
    const rows = await listAppGrants(token, incomplete => {
      if (incomplete) setMessage('Some permissions could not be verified. Check them at the original Home.');
    });
    setChoices(transferChoices(person, rows));
  });
  const download = (grant: PortableGrant) => run(async () => {
    const download = await encryptGrant(grant);
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([download.file], { type: 'application/jose' }));
    link.download = 'home-permission.jwe';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    setDownloadCode(download.code);
  });
  const inspect = () => run(async () => {
    const selected = file.current?.files?.[0];
    const secret = code.current?.value.trim() ?? '';
    if (file.current) file.current.value = '';
    if (code.current) code.current.value = '';
    const next = selected && selected.size <= MAX_FILE_BYTES && await openGrant(person, await selected.text(), secret);
    if (!next) { setMessage('Cannot read this permission. Check your account, estate, file and transfer code.'); return; }
    setPreview(next);
  });
  const save = (grant: PortableGrant) => run(async () => {
    const result = await restoreGrant(token, grant);
    setMessage(messages[result]);
    setPreview(null);
    setChoices(null);
  });
  return <div className="ui-panel-body">
    <p>Move one signed permission to the same account on another Home in this estate. You can review or revoke it there. The app must still ask for consent. Vault access, automated actions and older permissions stay here.</p>
    <fieldset disabled={busy} style={{ border: 0, padding: 0, minWidth: 0 }}>
      <legend><strong>On your original Home</strong></legend>
      {downloadCode ? <div>
        <p>Keep this transfer code separate from the encrypted file. Anyone with both can read the permission. Never send them to someone else.</p>
        <code style={{ overflowWrap: 'anywhere' }}>{downloadCode}</code>
        <div><button type="button" className="btn ghost" onClick={() => setDownloadCode('')}>Clear transfer code</button></div>
      </div> : choices === null ? <button type="button" className="btn ghost" onClick={review}>Review transferable permissions</button> :
        choices.length === 0 ? <p>No supported permissions found on this Home.</p> :
          choices.map(grant => <div key={grant.restore.ref} style={{ margin: '.5rem 0' }}>
            <Permission grant={grant} />
            <button type="button" className="btn ghost" onClick={() => download(grant)}>Download encrypted file</button>
          </div>)}
    </fieldset>
    <fieldset disabled={busy} style={{ border: 0, padding: 0, minWidth: 0, marginTop: '1rem' }}>
      <legend><strong>On your new Home</strong></legend>
      {preview ? <div>
        <Permission grant={preview} />
        <p>Restore only this permission to your connected apps. Home will check that it is still valid.</p>
        <button type="button" className="btn" onClick={() => save(preview)}>Restore permission</button>
        <button type="button" className="btn ghost" onClick={() => setPreview(null)}>Cancel</button>
      </div> : <div style={{ display: 'grid', gap: '.5rem', justifyItems: 'start' }}>
        <label>Encrypted file <input type="file" accept=".jwe,application/jose" ref={file} /></label>
        <label>Transfer code <input type="password" autoComplete="off" spellCheck={false} maxLength={43} ref={code} /></label>
        <button type="button" className="btn ghost" onClick={inspect}>Review file on this device</button>
      </div>}
    </fieldset>
    <div role="status">{busy ? 'Working…' : message}</div>
  </div>;
}
