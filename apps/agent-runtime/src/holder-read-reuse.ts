// One holder approval is seven serialized mailbox actions, and the issuer then
// inspects the same approval several more times. Each action used to repeat
// the chain custody read, the delegation check and the vault mailbox read
// (about one to two seconds together), so an approval that lives 30 seconds
// was mostly spent before the issuer could use it.
//
// Inside the owner's object, a positive answer is reused for a few seconds.
// A new consent or session always reads live and refreshes the answer. A grant
// or a mailbox write always reads live and forgets everything. A refusal, a
// missing mailbox and a failed read are never kept. This holds no authority:
// every action still runs every check in MailboxAccess against these answers.
//
// The issuer inspects one approval for up to ten seconds, so the window ended
// in the middle of its work and one inspection waited one to two seconds for
// the three reads. An answer that is still inside the window and older than
// three seconds now starts one new read and answers at once. The new answer
// replaces the kept one when it arrives. A refusal from the new read forgets
// the kept answer immediately, so the next action reads live. No answer is
// used after the window, exactly as before.
import type { MailboxPorts, MailboxRequest } from './federated-mailbox.js';
import type { NameAccessRequest } from './federated-name-access.js';
import type { ActorCredential } from './stands-for.js';

export const HOLDER_READ_REUSE_MS = 8_000;
export const HOLDER_READ_AHEAD_MS = 3_000;
type Reads = Pick<MailboxPorts, 'custody' | 'verify' | 'read'>;
type Kept = { at: number; value: Promise<unknown>; ahead?: true };

export class HolderReadReuse {
  private readonly kept = new Map<string, Kept>();
  constructor(private readonly now: () => number = Date.now, private readonly ttl = HOLDER_READ_REUSE_MS,
    private readonly ahead = HOLDER_READ_AHEAD_MS) {}

  clear() { this.kept.clear(); }

  private read<T>(key: string, live: boolean, keep: (value: T) => boolean, load: () => Promise<T>): Promise<T> {
    const at = this.now();
    const hit = this.kept.get(key);
    if (!live && hit && at >= hit.at && at - hit.at < this.ttl) {
      if (at - hit.at >= this.ahead && !hit.ahead) {
        hit.ahead = true;
        const next: Kept = { at, value: load() };
        next.value.then(value => {
          // A grant, a write or a live read since then already replaced or forgot this answer.
          if (this.kept.get(key) !== hit) return;
          if (keep(value as T)) this.kept.set(key, next);
          else this.kept.delete(key);
        }, () => { hit.ahead = undefined; });
      }
      return hit.value as Promise<T>;
    }
    // Age counts from the start of the read, never from its answer.
    const entry: Kept = { at, value: load() };
    this.kept.set(key, entry);
    const forget = () => { if (this.kept.get(key) === entry) this.kept.delete(key); };
    entry.value.then(value => { if (!keep(value as T)) forget(); }, forget);
    return entry.value as Promise<T>;
  }

  /** The name proof's one read (spec 466 L32): the same answer under the same rule. A new consent reads live. */
  custody(action: NameAccessRequest['action'], actor: ActorCredential, load: () => Promise<boolean>): Promise<boolean> {
    return this.read('custody ' + JSON.stringify(actor), action === 'consent' || action === 'session', ok => ok === true, load);
  }

  /** `key` names the stored delegation, so a replaced grant never meets an older answer. */
  ports<P extends Reads>(action: MailboxRequest['action'], key: (wire: Parameters<Reads['verify']>[0]) => string, ports: P): P {
    if (action === 'grant' || action === 'write') {
      this.clear();
      return ports;
    }
    const live = action === 'consent' || action === 'session' || action === 'ready';
    return {
      ...ports,
      custody: actor => this.read('custody ' + JSON.stringify(actor), live, ok => ok === true, () => ports.custody(actor)),
      verify: wire => this.read('wire ' + key(wire), live, ok => ok === true, () => ports.verify(wire)),
      read: async wire => structuredClone(
        await this.read('mailbox ' + key(wire), live, found => found !== null, () => ports.read(wire))),
    };
  }
}
