// Spec 399. This entrypoint runs the selected gates only. Even LIVE_GATES_RENEW=1
// cannot add persona, playbook or organization writes to this command.
import { runLiveGates } from './live-gates.mts';

await runLiveGates({ renew: false });
