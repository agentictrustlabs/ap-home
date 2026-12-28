'use client';
// The existing member and steward commands run in Ask. Only private credential
// decisions and a holder's approved presentation use the session ceremony.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Address, Hex } from 'viem';
import type { DelegationWire } from '../../lib/delegation';
import type { MembershipReview } from '@ap-home/shared/membership-decision';
import { useSession } from '../../context/session';
import { askCommand } from '../../home/ask-command';
import { resolveVia, signHashFor } from '../../home/onboarding';
import { PRIVATE_HOME_CREDENTIALS } from '../../lib/home-routing';
import {
  approveDisclosure, checkMembership, decideMembership, introduce, membershipClient, membershipCommand,
  membershipTarget, requestMembershipReview, reviewDisclosure, type Disclosure, type HeldMembership, type MembershipClient,
} from '../../home/organization-member';
import { Button, Card, Chip, ErrorNote, KeyValue, Meta, Section, Toolbar } from '../../ui';

export const membershipEnabled = PRIVATE_HOME_CREDENTIALS && process.env.NEXT_PUBLIC_HOME_MEMBERSHIP === 'enabled';
const date = (t: number) => new Date(t * 1000).toLocaleString();

type Approval = { member: string; steward: string; wire: DelegationWire; resume(): void; cancel(): void };
type Props = { organization?: string; recordKey?: string; approval?: Approval };

export function OrganizationMembership(props: Props) {
  const { session, agentAddress, agentDeployed, profile } = useSession();
  if (props.approval && (!session?.token || !agentDeployed || agentAddress?.toLowerCase() !== props.approval.steward))
    return <Button onClick={props.approval.cancel}>Session changed. Cancel review</Button>;
  if (!membershipEnabled || !session?.token || !agentAddress || !agentDeployed ||
      (props.recordKey && !props.recordKey.startsWith('credential.received:organization:ap-account-v1:'))) return null;
  const owner = agentAddress.toLowerCase() as Address;
  const client = membershipClient(owner, session.token, async digest =>
    (await signHashFor(resolveVia(profile?.credential, session.via), owner, { token: session.token }))(digest));
  return <Ceremony key={owner + (props.organization ?? props.recordKey ?? '') + (props.approval?.wire.salt ?? '')} {...props} client={client} />;
}

type Run = (work: (live: () => boolean) => Promise<void>, message: string) => void;
function Ceremony({ client, organization, recordKey, approval }: Props & { client: MembershipClient }) {
  const active = useRef(false), working = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const run: Run = (work, message) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    void work(() => active.current).catch(() => setError(message)).finally(() => {
      working.current = false;
      setBusy(false);
    });
  };
  const status = error ? <ErrorNote>{error}</ErrorNote> : busy ? <p role="status">Working…</p> : null;
  return recordKey
    ? <MembershipRecord client={client} recordKey={recordKey} run={run} busy={busy}>{status}</MembershipRecord>
    : <MembershipDecision client={client} organization={organization} approval={approval} run={run} busy={busy}>{status}</MembershipDecision>;
}

type Screen = { client: MembershipClient; run: Run; busy: boolean; children: ReactNode };

function MembershipDecision({ client, organization, approval, busy, run, children }: Screen & Props) {
  const [address, setAddress] = useState(approval?.member ?? '');
  const [review, setReview] = useState<MembershipReview>();
  const [accepted, setAccepted] = useState(false);
  const [offered, setOffered] = useState(false);
  const target = membershipTarget(client.owner, address, organization);
  const steward = organization !== undefined;
  useEffect(() => {
    if (approval) return;
    let live = true;
    void import('../../home/ask').then(async ({ askIsAvailable, homeScope }) => {
      if (!askIsAvailable()) return;
      const scope = await homeScope({ kind: organization ? 'org' : 'person' }, organization ?? client.owner);
      if (live) setOffered(!!scope.capabilities?.includes(organization ? 'credential.issue' : 'credential.request'));
    }).catch(() => setOffered(false));
    return () => { live = false; };
  }, [organization, client.owner, approval]);

  if (!approval && !offered) return null;
  const reset = () => { setReview(undefined); setAccepted(false); approval?.cancel(); };
  const terms = review && ('challenge' in review ? review.envelope.decision.consent : review.envelope.decision);
  return (
    <Section title={steward ? 'Issue a membership credential' : 'Prove membership in an organization'} testId="membership-decision">
      <Card title={steward ? 'For an existing member' : 'A private credential from your organization'}>
        <p>{approval ? 'Your delegation is in place for this request. Review the private membership details before signing.'
          : steward
          ? 'Review a member’s request. Ask checks your delegation and asks for confirmation before the organization issues the credential.'
          : 'Already a member of a church or another organization? Request one credential for your vault. You can use your account without a public name. Sharing takes a separate decision.'}</p>
        <label><Meta>{steward ? 'Member account' : 'Organization account'}</Meta>
          <input className="ui-input" autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={42} disabled={busy || !!approval}
            placeholder="0x…" value={address} onChange={e => { setAddress(e.target.value); reset(); }} />
        </label>
        {address && !target && <ErrorNote>Use distinct accounts for the member, organization and reviewing steward.</ErrorNote>}
        {review && target && terms ? <>
          <KeyValue rows={[
            ['Issuer', target.org], ['Member', target.member], ['Claim', 'Current membership'],
            ['Decision expires', date(terms.validUntil)],
            ['Delivery', terms.delivery ? 'Save automatically after publication' : 'Save when issuance completes'],
            ...('challenge' in review
              ? [['Respond by', date(review.challenge.expires)] as [string, string]]
              : [['Valid from', date(review.envelope.decision.credentialValidFrom)] as [string, string],
                ['Valid until', date(review.envelope.decision.credentialValidUntil)] as [string, string]]),
          ]} />
          <details><summary>Credential agreement</summary>
            <KeyValue rows={[
              ['Agreement', terms.agreementDigest], ['Definition', terms.definitionDigest],
              ['Policy', terms.policyDigest], ['Decision starts', date(terms.validFrom)],
              ['Custody epoch', review.envelope.custodyEpoch],
            ]} />
          </details>
          <p>{steward ? 'Your signature approves this credential and its dates. Confirmation resumes issuance in Ask.'
            : 'Sign the storage choice and a fresh proof that you control this account. You may see two prompts. Have your steward ready to respond within one minute.'}</p>
          <Toolbar>
            <Button disabled={busy} variant="primary" onClick={() => run(async live => {
              const command = await decideMembership(client, target, review, approval?.wire);
              if (!live()) return;
              setReview(undefined); setAccepted(true);
              if (approval) approval.resume();
              else askCommand(command);
            }, 'The decision could not be confirmed. Cancel and review a fresh request before trying again.')}>
              {steward ? 'Approve this credential' : 'Agree and request in Ask'}
            </Button>
            <Button disabled={busy} onClick={reset}>Cancel</Button>
          </Toolbar>
        </> : <>
          {accepted && <p role="status">Decision recorded. Check Ask for the outcome.</p>}
          <Toolbar>
            {steward && !approval
              ? <Button disabled={!target || busy} onClick={() => target && askCommand(membershipCommand(target))}>Continue in Ask</Button>
              : <Button disabled={!target || busy} onClick={() => target && run(async () => {
              const next = await requestMembershipReview(client, target, approval?.wire);
              setReview(next); setAccepted(false);
            }, 'No current decision is available for these accounts. Check the membership, approvals and private service access.')}>
              {steward ? 'Review issuance' : 'Review storage and request'}
            </Button>}
            {approval && <Button disabled={busy} onClick={reset}>Cancel</Button>}
            {accepted && target && <Button disabled={busy} onClick={() => askCommand(membershipCommand(target))}>Resume in Ask</Button>}
          </Toolbar>
        </>}
        {children}
      </Card>
    </Section>
  );
}

function download(name: string, text: string) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function MembershipRecord({ client, recordKey, busy, run, children }: Screen & { recordKey: string }) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof checkMembership>>>();
  const [pairing, setPairing] = useState('');
  const [channel, setChannel] = useState<Hex>();
  const [review, setReview] = useState<Disclosure>();
  const [exported, setExported] = useState(false);
  const clear = () => { setPairing(''); setChannel(undefined); setReview(undefined); setExported(false); };
  const decline = () => run(async () => {
    const response = await client.send({ action: 'decline', channelBinding: channel });
    if (response.declined !== true) throw Error('decline');
    clear();
  }, 'The introduction could not be closed. Let it expire before trying again.');
  const check = () => run(async () => {
    clear(); setResult(undefined);
    setResult(await checkMembership(client, recordKey));
  }, 'Home could not check this record. Check your vault access or try again later.');
  const held: HeldMembership | undefined = typeof result === 'object' ? result : undefined;
  return <div aria-busy={busy}>
    <Button disabled={busy} onClick={check}>{result ? 'Check again' : 'Check membership'}</Button>
    {typeof result === 'string' && <Chip tone="warn">{result === 'suspended' ? 'Suspended' : result === 'revoked' ? 'Revoked' : 'Not verified'}</Chip>}
    {held && <>
      <p role="status">Verified at {date(held.checkedAt)}</p>
      <KeyValue rows={[['Issuer', held.issuer], ['Valid until', new Date(held.validUntil).toLocaleString()]]} />
      {held.verifier && <details>
        <summary>Prove membership to the workshop</summary>
        <KeyValue rows={[['Workshop', held.verifier], ['Your account', held.holder]]} />
        {!channel && !exported && <>
          <p>Use the pairing code from your private session with this workshop. Check its account above. The introduction reveals your account to the workshop.</p>
          <label><Meta>Pairing code</Meta>
            <input className="ui-input" autoComplete="off" autoCapitalize="off" spellCheck={false} disabled={busy} maxLength={66}
              placeholder="0x…" value={pairing} onChange={e => setPairing(e.target.value)} />
          </label>
          <Button disabled={busy || !/^0x(?!0{64}$)[0-9a-f]{64}$/.test(pairing)} onClick={() => run(async live => {
            const intro = await introduce(client, held, pairing);
            if (!live()) return;
            download('introduction.json', intro.introduction);
            setPairing(''); setChannel(intro.channelBinding);
          }, 'Introduction unavailable. Confirm the pairing code and try again.')}>Sign and download introduction</Button>
        </>}
        {channel && !review && <>
          <p>Give the introduction to the workshop through that private session. Open its signed request here within five minutes.</p>
          <label><Meta>Workshop request</Meta>
            <input type="file" className="ui-input" accept=".json,application/json" disabled={busy} onChange={e => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) run(async () => {
                if (file.size > 16384) throw Error('size');
                const wire = await file.text();
                const wrapper = JSON.parse(wire);
                const request = typeof wrapper?.request === 'string' && wrapper.channelBinding === channel &&
                  Object.keys(wrapper).length === 2 ? wrapper.request : wire;
                setReview(await reviewDisclosure(client, held, channel, request));
              }, 'This request could not be verified. Confirm the workshop and start a new introduction.');
            }} />
          </label>
          <Button disabled={busy} onClick={decline}>Start over</Button>
        </>}
        {review && <>
          <p>The workshop asks for proof of current membership for admission. It will receive the full signed credential, both account identifiers, dates and private evidence used to check status.</p>
          <KeyValue rows={[['Purpose', 'Workshop admission'], ['Retention', 'None requested'], ['Further sharing', 'Prohibited by request'], ['Reply by', date(review.expires)]]} />
          <p>The downloaded file is private and unencrypted. Send it only through your paired session and delete the local copy afterward.</p>
          <Toolbar>
            <Button variant="primary" disabled={busy} onClick={() => run(async live => {
              const response = await approveDisclosure(client, review);
              if (!live()) return;
              download('presentation.json', response);
              clear(); setExported(true);
            }, 'No presentation was downloaded. Start over with a new introduction.')}>Approve and download presentation</Button>
            <Button disabled={busy} onClick={decline}>Decline</Button>
          </Toolbar>
        </>}
        {exported && <p role="status">Presentation prepared. Send the file privately to the workshop before the request expires.</p>}
      </details>}
    </>}
    {children}
  </div>;
}
