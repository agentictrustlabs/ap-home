'use client';
import { useEffect, useState } from 'react';
import { useSession } from '../../../src/context/session';
import { whitelabel } from '../../../src/whitelabel/config';
import { CAIP2_NETWORK } from '../../../src/lib/chain';
import { requestEstateCredentials } from '../../../src/home/estate-credentials-client';
import { requestAccountEmail } from '../../../src/home/account-email-client';
import { readFederatedStanding } from '../../../src/components/portal/FederatedCredentials';
import { finishApprovalWindow } from '../../../src/lib/approval-window';
import { reviewTarget, summaries, labels, titles, type Key } from '../../../src/lib/credential-review';

export default function Review() {
  const { session, agentAddress, credentialCheckReady } = useSession();
  const target = typeof window !== 'undefined' && window.opener && window.top === window
    ? reviewTarget(location.search, whitelabel.relyingApps) : null;
  if (!target) return <p>Open credential review from the connected app. <a href="/credentials">My credentials</a></p>;
  if (!session || !credentialCheckReady || !agentAddress) return <p role="status">Preparing access to your vault…</p>;
  return <Sheet key={agentAddress} token={session.token} holder={'did:pkh:' + CAIP2_NETWORK + ':' + agentAddress.toLowerCase()} target={target} />;
}
function Sheet({token,holder,target}:{token:string;holder:string;target:NonNullable<ReturnType<typeof reviewTarget>>}) {
  const [result,setResult] = useState<{rows:ReturnType<typeof summaries>; checkedAt:number} | null>(null);
  const [done,setDone] = useState(false);
  useEffect(() => {
    let active = true;
    setResult(null);
    void Promise.all([
      requestEstateCredentials(token, 'status'), requestAccountEmail(token, 'status'),
      readFederatedStanding(token).catch(() => null),
    ]).then(([estate,account,fed]) => {
      if (active) setResult({rows:summaries(estate, account, fed === 'disabled' || (fed && typeof fed === 'object' && 'email' in fed) ? fed : null), checkedAt:Date.now()});
    });
    return () => { active=false; };
  }, [token]);
  function finish(share: boolean) {
    if (share && (!result || Date.now()-result.checkedAt > 120000)) { location.reload(); return; }
    setDone(true);
    finishApprovalWindow(window, {targetOrigin:target.origin,
      message: {type:'ap.credential-review.v1', state:target.state, ...(share ? {holder, ...result} : {cancelled:true})},
      onStillOpen: () => setDone(true)});
  }
  if (done) return <p role="status">You can close this window.</p>;
  return <section style={{maxWidth:540,margin:'1rem auto',lineHeight:1.55}}>
    <h1>Review credentials</h1>
    <p>Show these results once in <strong>{target.app}</strong> ({new URL(target.origin).hostname})?</p>
    <p>Only the status, issuer method and expiry go back with your agent ID and the time of this check. Your email, name and credential files stay here.</p>
    {!result ? <p role="status">Checking with your agent…</p> : <dl>{(Object.keys(titles) as Key[]).map(key=>{
      const row=result.rows[key];
      return <div className="ui-card" style={{padding:'10px 14px',margin:'6px 0'}} key={key}>
        <dt><strong>{titles[key]}</strong></dt><dd style={{margin:0}}>{labels[row.status]}{row.method && ' · '+row.method}
        {row.until && ' · Expires '+new Date(row.until).toLocaleDateString()}</dd></div>;
    })}</dl>}
    <div style={{display:'flex',flexWrap:'wrap',gap:12}}>
      <button className="ui-btn ui-btn-primary" type="button" disabled={!result} onClick={()=>finish(true)}>Show in {target.app}</button>
      <button type="button" className="ui-btn" onClick={()=>finish(false)}>Cancel</button>
    </div>
    <p><a target="_blank" rel="noopener noreferrer" href="/credentials">Manage credentials</a></p>
  </section>;
}
