'use client';
import { useEffect, useState } from 'react';
import type { Address } from '@agenticprimitives/types';
import { useSession } from '../../context/session';
import { Button, ErrorNote, Meta, Section } from '../../ui';
import { NetworkConsentError, hasNetworkStorageApproval, networkEnrollment, updateNetworkMandate, type NetworkEnrollment } from '../../lib/network-consent';
import { activateInteractionsIfNeeded, resolveVia, signHashFor } from '../../home/onboarding';

export function NetworkApproval() {
  const { session, agentAddress, profile, agentName } = useSession();
  const [state, setState] = useState<NetworkEnrollment>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const token = session?.token;
  useEffect(() => {
    let current = true;
    setState(undefined);
    setFailure(undefined);
    if (agentAddress && token)
      void networkEnrollment(agentAddress, token)
        .then((status) => {
          if (current) setState(status);
        })
        .catch((error) => {
          if (current) setFailure(error instanceof NetworkConsentError ? error.message :
            'The account check did not finish. Check access again.');
        });
    return () => {
      current = false;
    };
  }, [token, agentAddress, attempt]);
  const change = async (remove: boolean) => {
    if (!state || busy || !agentAddress || !token || state.owner !== agentAddress.toLowerCase()) return;
    setBusy(true);
    setFailure(undefined);
    let step = 'The account could not confirm this request. Check access again.';
    try {
      const owner = agentAddress as Address;
      const via = resolveVia(profile?.credential, session?.via);
      if (state.mode === 'personal' && (remove || !state.mandateActive)) {
        step = remove ? 'The agent did not confirm removal. Check access again.' :
          'The agent did not confirm your approval. Check access again before signing.';
        await updateNetworkMandate(
          owner,
          token,
          state,
          remove ? undefined : async (hash) => (await signHashFor(via, owner, { token }))(hash)
        );
      }
      if (remove ? hasNetworkStorageApproval(state) : !state.enabled) {
        step = remove ? 'Could not confirm removal of vault access. Check access again.' :
          'Your agent is approved, but vault access is still pending. Check access again to finish setup.';
        const result = await activateInteractionsIfNeeded(
          owner,
          via,
          { token },
          true,
          undefined,
          remove ? 'remove' : 'allow'
        );
        if (!result.ok || result.skipped) throw Error();
      }
      step = 'The vault did not confirm the change. Check access again to see the latest status.';
      const current = await networkEnrollment(owner, token);
      setState(current);
      if ((remove ? hasNetworkStorageApproval(current) : !current.enabled) ||
          (current.mode === 'personal' && current.mandateActive === remove))
        throw Error();
    } catch (error) {
      // A signature or grant may already have been saved. Require a fresh
      // owner read before offering another approval or removal.
      setState(undefined);
      setFailure(error instanceof NetworkConsentError ? error.message : step);
    } finally {
      setBusy(false);
    }
  };
  const active = state?.enabled && state?.mandateActive && state?.eligible;
  const renew = state?.storageApproved === true && !state.enabled && state.mandateActive;
  return (
    <Section title="Salt Exchange networking" testId="personal-network-approval">
      {failure && (
        <>
          <ErrorNote>{failure}</ErrorNote>
          <Button disabled={busy} onClick={() => setAttempt((n) => n + 1)}>Check access again</Button>
        </>
      )}
      {!state && !failure && <Meta>Checking your account…</Meta>}
      {state && state.owner === agentAddress?.toLowerCase() && (
        <>
          <Meta>
            {agentName || agentAddress} ·{' '}
            {active
              ? 'Networking is enabled. Return to Salt Exchange to see your network.'
              : state.eligible && renew
              ? 'Your vault session needs to be renewed. Your connections and privacy settings stay the same.'
              : state.eligible
              ? 'Check that this is the same account you use for Salt Exchange before approving.'
              : 'Open Networking in Salt Exchange and choose Review access using this same account. If the account shown here is different, sign in with your Salt Exchange account.'}
          </Meta>
          {!active && state.eligible && (
            <>
              <p>
                Your agent can search for members, send and answer connection requests, manage blocks and apply your
                sharing choices. It can answer other members’ searches only with permitted details.
              </p>
              <p>
                It can read and save connections, permissions and receipts in your personal vault. This approval leaves your contact details private and grants no permission to spend funds or publish credentials.
              </p>
              {state.challenge && (
                <Meta>
                  Signing authorizes this agent until {new Date(state.challenge.validUntil).toLocaleString()}. No
                  transaction is posted to the blockchain.
                </Meta>
              )}
              <Button disabled={busy || !(state.mandateActive || state.challenge)} onClick={() => void change(false)}>
                {busy ? 'Confirming…' : renew ? 'Renew vault access' : 'Approve Salt Exchange networking'}
              </Button>
            </>
          )}
          {(hasNetworkStorageApproval(state) || (state.mode === 'personal' && state.mandateActive)) && (
            <>
              <Meta>Removing access stops your agent from using this network and keeps your vault records.</Meta>
              <Button disabled={busy} onClick={() => void change(true)}>
                Remove access
              </Button>
            </>
          )}
        </>
      )}
    </Section>
  );
}
