'use client';

import { useRef, useState } from 'react';
import { listAppGrants } from '../../lib/app-grants';
import { encryptGrant, MAX_FILE_BYTES, openGrant, restoreGrant, reviewTransfer } from '../../lib/app-grant-transfer';
import type { PortableGrant } from '../../lib/portable-grant-client';

function Permission({ grant }: { grant: PortableGrant }) {
  return <div>
    <strong>{grant.client.name}</strong> · {grant.restore.template === 'site-login' ? 'Sign in' : 'Ask your agent as you'} · expires {new Date(grant.until).toLocaleDateString()}
    <div style={{ overflowWrap: 'anywhere' }}>{grant.client.shared ? 'Several sites use this address. The site is unknown. ' : 'Delegate '}{grant.restore.delegation.delegate}</div>
  </div>;
}

type Review = ReturnType<typeof reviewTransfer>;
const parts = {
  login: 'Sign in', ask: 'Ask as you', vault: 'Vault access', assistant: 'Assistant with automated actions',
  act: 'Automated action', older: 'Older permission', other: 'Other permission',
};
const reasons = {
  missing: 'Signed permission or reference missing', unverified: 'Home could not match the permission to this account and app',
  expired: 'Expired', unsupported: 'Requires fresh consent if still needed', older: 'Review at the original Home',
};

function Inventory({ review }: { review: Review }) {
  const { choices, excluded, incomplete, excludedCount, freshCount, alternatives, duplicates } = review;
  return <>
    {incomplete && <p role="alert">Home could not check the whole list. These totals cover only the entries shown. Keep the original Home and refresh before finishing.</p>}
    <p><strong>{choices.length} {choices.length === 1 ? 'permission available' : 'permissions available'} for download</strong> · {excludedCount} {excludedCount === 1 ? 'record excluded' : 'records excluded'}.</p>
    {duplicates > 0 && <p>{duplicates} duplicate {duplicates === 1 ? 'copy was' : 'copies were'} counted only once.</p>}
    {alternatives.length > 0 && <p role="alert">
      Multiple files are available for {alternatives.join(', ')}. Only one permission per app can be restored.
      Choose one and review the others at the original Home. An existing entry will stay in place.
    </p>}
    {excluded.length > 0 && <>
      <strong>Excluded from downloads</strong>
      <ul>{excluded.map((entry, i) => <li key={i}>
        {entry.label} · {parts[entry.part]}{entry.count > 1 ? ` × ${entry.count}` : ''} — {reasons[entry.reason]}
      </li>)}</ul>
      {freshCount > 0 && <p>{freshCount} expired or unsupported {freshCount === 1 ? 'record requires' : 'records require'} fresh consent if you still need access.</p>}
      <p>Review these records in Connected before leaving this Home. Check missing or unverified permissions with the app. Downloading a file does not revoke anything.</p>
    </>}
    {choices.length > 0 && <p>Choose one file at a time. Your new Home checks each permission before restoring it.</p>}
  </>;
}

const messages = {
  conflict: 'The permission list changed, is full or already contains this permission. Review your connected apps before retrying.',
  session: 'Sign in again with a credential that controls this account.',
  storage: 'This Home cannot save the permission safely. Keep your original copy.',
  refused: 'Home could not verify the permission. Check its status at the original Home.',
  saved: 'Permission restored for review and revocation. Confirm it in Connected before deleting your file and code.',
};

export function AppGrantTransfer({ token, person }: { token: string; person: string }) {
  const [inventory, setInventory] = useState<Review | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [downloadCode, setDownloadCode] = useState('');
  const [preview, setPreview] = useState<PortableGrant | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const code = useRef<HTMLInputElement>(null);
  const run = async (work: () => Promise<void>, failure = 'Could not complete the transfer. Keep your original permission and try again.') => {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try { await work(); }
    catch { setMessage(failure); }
    finally { setBusy(false); }
  };
  const review = () => run(async () => {
    setInventory(null);
    let incomplete = false;
    const rows = await listAppGrants(token, value => { incomplete = value; });
    setInventory(reviewTransfer(person, rows, incomplete));
  }, 'Home could not load the permission list. Review it again before downloading.');
  const download = (grant: PortableGrant) => run(async () => {
    if (grant.until <= Date.now()) {
      setInventory(null);
      setMessage('This permission has expired. Review the current list before downloading.');
      return;
    }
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
    setInventory(null);
  });
  return <div className="ui-panel-body">
    <p>Move one signed permission to the same account on another Home in this estate. You can review or revoke it there. The app must still ask for consent. Vault access, automated actions and older permissions stay here.</p>
    <fieldset disabled={busy} style={{ border: 0, padding: 0, minWidth: 0 }}>
      <legend><strong>On your original Home</strong></legend>
      {inventory && !downloadCode && <Inventory review={inventory} />}
      {downloadCode ? <div>
        <p>Keep this transfer code separate from the encrypted file. Anyone with both can read the permission. Never send them to someone else.</p>
        <code style={{ overflowWrap: 'anywhere' }}>{downloadCode}</code>
        <div><button type="button" className="btn ghost" onClick={() => setDownloadCode('')}>Clear transfer code</button></div>
      </div> : <>
        <button type="button" className="btn ghost" onClick={review}>{inventory ? 'Refresh permissions' : 'Review transferable permissions'}</button>
        {inventory?.choices.map(grant => <div key={grant.restore.ref} style={{ margin: '.5rem 0' }}>
          <Permission grant={grant} />
          <button type="button" className="btn ghost" onClick={() => download(grant)}>Download encrypted file</button>
        </div>)}
      </>}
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
