/**
 * HOW OFTEN A SCRIPT ASKS THE CHAIN WHETHER ITS TRANSACTION IS IN.
 *
 * viem asks every 4 seconds unless told otherwise (it assumes a 12-second block). An AP town's chain makes a block a
 * second and its blocks are final, so every operation a build script sent took 4 seconds where the chain had answered
 * in one: some forty of them in an estate build. These scripts run only against a town's chain.
 * CHAIN_POLL_MS overrides it (100 to 60000).
 */
const asked = Number(process.env.CHAIN_POLL_MS);
export const CHAIN_POLL_MS = Number.isSafeInteger(asked) && asked >= 100 && asked <= 60_000 ? asked : 250;

// Every script that sets its polling from here sends to a town's chain: the receipt comes back with the send where
// the town's gateway can do that (send-sync.mts).
import { installSendSync } from './send-sync.mts';
installSendSync();
