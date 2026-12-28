'use client';
// Mount only inside the enrolled custodian's authenticated private client.
// No web session, inferred plan, URL search parameters or account switch.
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Hex } from 'viem';
import {
  createPrivateMembershipClient, type MembershipReleaseReview, type PrivateMembershipPorts,
} from '../../home/private-membership';
import { downloadMembershipFile, readWorkshopRequest } from '../../home/membership-files';
import { Button, KeyValue, Section, Toolbar } from '../../ui';

type Client = ReturnType<typeof createPrivateMembershipClient>;
type Props = {
  /** Stable, private session ports. Remount with a different key on a session change. */
  ports: Omit<PrivateMembershipPorts, 'approve'>;
  enrollment?: {
    draft: unknown;
    accept(signed: Awaited<ReturnType<Client['signAcceptance']>>): Promise<void>;
  };
  request(command: Awaited<ReturnType<Client['consent']>>): Promise<void>;
  recordKey?: string;
};
type Choice = { shown: MembershipReleaseReview; resolve(value: Hex | null): void };
const date = (t: number) => new Date(t * 1000).toLocaleString();

export function PrivateMembershipHolder(props: Props) {
  const { holder, issuer, workshopDid, agreementDigest, plan } = props.ports;
  const context = [holder, issuer, workshopDid, agreementDigest, plan.factory, plan.initializationDigest, props.recordKey];
  return <EnrolledMember key={JSON.stringify(context)} {...props} />;
}

function EnrolledMember({ ports, enrollment, request, recordKey }: Props) {
  const [decision, setDecision] = useState<MembershipReleaseReview>();
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [pairing, setPairing] = useState('');
  const [channel, setChannel] = useState<Hex>();
  const [verified, setVerified] = useState(false);
  const pending = useRef<Choice | null>(null), running = useRef(false), live = useRef(false);
  const denied = useRef(false);
  useLayoutEffect(() => {
    live.current = true;
    return () => { live.current = false; pending.current?.resolve(null); pending.current = null; };
  }, []);
  const client = useMemo(() => {
    const active = () => { if (!live.current) throw Error('closed'); };
    try {
      return createPrivateMembershipClient({
        ...ports,
        async sign(digest) { active(); return ports.sign(digest); },
        async send(command) { active(); return ports.send(command); },
        approve(shown) {
          active();
          return new Promise<Hex | null>(resolve => {
            if (pending.current) return resolve(null);
            pending.current = { shown, resolve };
            setDecision(shown);
          });
        },
      });
    } catch { return null; }
  }, [ports]);
  if (!client) return <p role="alert">This private enrollment could not be verified.</p>;

  function decide(allow: boolean) {
    if (!pending.current || pending.current.shown !== decision || !decision) return;
    pending.current.resolve(allow ? decision.releaseDigest : null);
    denied.current = !allow;
    pending.current = null;
    setDecision(undefined);
  }
  function run(work: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    denied.current = false;
    setStatus('');
    setBusy(true);
    void work().catch(() => setStatus(denied.current ? 'Declined. Nothing was signed.' :
      'This step could not be confirmed. Check your private session before trying again.')).finally(() => {
      running.current = false; setBusy(false);
    });
  }

  return <Section title="Private church membership" testId="private-membership-holder">
    <p>This enrolled account can sign before deployment. Each step needs your approval.</p>
    <KeyValue rows={[['Your agent', ports.holder], ['Church', ports.issuer]]} />
    {decision ? <div role="group" aria-label="Review private disclosure">
      <p>{decision.disclosure}</p>
      <p>Account setup can reveal your initial custodians and recovery details. The recipient could copy this information.</p>
      <KeyValue rows={[['Recipient', decision.recipient], ['Approve before', date(decision.expires)]]} />
      {decision.termsContext && <p>Terms {decision.termsContext}</p>}
      {decision.consentUntil && <p>Storage consent until {date(decision.consentUntil)}</p>}
      {decision.membershipUntil && <p>Membership ends {date(decision.membershipUntil)}</p>}
      {decision.validUntil && <p>Credential valid until {new Date(decision.validUntil).toLocaleString()}</p>}
      <details>
        <summary>Review technical details</summary>
        <KeyValue rows={[['Account factory', decision.factory], ['Setup digest', decision.initializationDigest],
          ['Agreement', decision.agreementDigest], ['Disclosure digest', decision.releaseDigest]]} />
      </details>
      <Toolbar>
        <Button variant="primary" onClick={() => decide(true)}>Approve this disclosure</Button>
        <Button onClick={() => decide(false)}>Decline</Button>
      </Toolbar>
    </div> : <>
      {enrollment && <Button disabled={busy} onClick={() => run(async () => {
        const signed = await client.signAcceptance(enrollment.draft);
        if (!live.current) return;
        await enrollment.accept(signed);
        setStatus('Acceptance sent to the church.');
      })}>Review membership acceptance</Button>}
      <Button disabled={busy} onClick={() => run(async () => {
        const command = await client.consent();
        if (!live.current) return;
        await request(command);
        setStatus('Request passed to Ask for its usual checks.');
      })}>Review credential request</Button>
      {recordKey && <>
        <Button disabled={busy || !!channel} onClick={() => run(async () => {
          setVerified(false);
          const result = await client.check(recordKey);
          setVerified(result.result === 'valid');
          setStatus(result.result === 'valid' ? 'Membership verified.' :
            result.result === 'revoked' ? 'Revoked' : result.result === 'suspended' ? 'Suspended' : 'Unable to verify membership.');
        })}>Check membership</Button>
        {verified && <>
          <KeyValue rows={[['Workshop', ports.workshopDid]]} />
          <p>Files contain private, unencrypted data. Send them only to the workshop through your paired session, then delete the local copies.</p>
          {!channel ? <>
            <label>Private pairing code
              <input className="ui-input" autoComplete="off" autoCapitalize="off" spellCheck={false} disabled={busy}
                value={pairing} maxLength={66} onChange={e => setPairing(e.target.value)} />
            </label>
            <Button disabled={busy || !/^0x(?!0{64}$)[a-f0-9]{64}$/.test(pairing)} onClick={() => run(async () => {
              const intro = await client.introduce(pairing as Hex);
              if (!live.current) return;
              downloadMembershipFile('introduction.json', JSON.stringify({ introduction: intro.introduction, wrapper: intro.wrapper }));
              setChannel(intro.channelBinding); setPairing('');
              setStatus('Share the introduction privately. Open the signed workshop request here within five minutes.');
            })}>Review introduction</Button>
          </> : <>
            <label>Signed workshop request
              <input type="file" className="ui-input" accept=".json,application/json" disabled={busy} onChange={e => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (!file) return;
                run(async () => {
                  const wire = await readWorkshopRequest(file, channel);
                  setChannel(undefined);
                  const response = await client.present({ key: recordKey, request: wire, channelBinding: channel });
                  if (!live.current) return;
                  downloadMembershipFile('presentation.json', JSON.stringify(response));
                  setStatus('Send the presentation privately before the request expires.');
                });
              }} />
            </label>
            <Button disabled={busy} onClick={() => run(async () => {
              setChannel(undefined);
              await client.decline(channel);
              setStatus('Introduction closed.');
            })}>Start over</Button>
          </>}
        </>}
      </>}
      {busy && <p role="status">Checking…</p>}
    </>}
    {status && <p role="status">{status}</p>}
  </Section>;
}
