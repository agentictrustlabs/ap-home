// A PAYMENT TO ANOTHER CHAIN LEAVES AS A BRIDGE MESSAGE, and lands only when the federation's relay carries it. The
// relay looks by itself once a minute, which made every paid name wait up to 60 s for nothing (spec 466 L17). So the
// runtime, which has just seen the payment's receipt, asks it to look at this chain now.
//
// The ask names a chain and nothing else. The relay reads the message from the chain, so an ask can neither make nor
// change one; a lost ask costs the minute it used to cost, and never the payment.
import { keccak256, toBytes } from 'viem';

/** `RelayNudge` of `ap-federation-relay` (ap-studio `federation-relay.mjs`), by service binding. */
export interface FederationRelay { nudge(chainId: number): Promise<{ asked: boolean; delivered?: number; waiting?: number }> }

export const MESSAGE_SENT = keccak256(toBytes(
  'MessageSent(bytes32,uint64,address,address,uint256,(uint8,uint64,uint64,uint64,address,address,uint256,bytes))'));

export async function askRelay(relay: FederationRelay | undefined, chainId: number, logs: readonly { topics: readonly string[] }[] | undefined): Promise<void> {
  if (!relay || !logs?.some((l) => l.topics[0] === MESSAGE_SENT)) return;
  try {
    const r = await relay.nudge(chainId);
    if (!r.asked || r.waiting) console.warn(JSON.stringify({ kind: 'relay_nudge', asked: r.asked, waiting: r.waiting ?? 0 }));
  } catch { console.warn(JSON.stringify({ kind: 'relay_nudge', asked: false })); }
}
