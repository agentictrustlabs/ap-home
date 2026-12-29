// THE TWO RECORDS EVERY ASK READS FIRST, KEPT BY THE PRINCIPAL'S OWN OBJECT. The playbook and the budget change rarely,
// and each cost a vault round trip (~1 s) whenever nobody had asked for a minute. The vault stays the record: this is a
// copy in the object's own storage, which outlives an idle object, and losing it costs one read.
//
// WHEN IT IS REPLACED. Every write the object makes drops the copy first and keeps what the vault accepted, so a limit
// or a playbook set at the Home applies to the next ask. A copy older than a minute is still answered, and the vault is
// asked behind that answer: a write made elsewhere (a charter script) applies one ask later. A refusal drops the copy.
// It answers only under the grant it was read under, never after `HELD_MAX_MS`, and it decides nothing: which playbook
// digest may run is checked by the reader on every ask.
export const HELD_RECORDS: ReadonlySet<string> = new Set(['archetype.assignment', 'agent.budget']);
export const HELD_REFRESH_MS = 60_000;
export const HELD_MAX_MS = 24 * 60 * 60_000;
/** Durable Object storage takes 2 MB a value; a larger playbook is read from the vault as before. */
const HELD_MAX_CHARS = 1_500_000;
const keyOf = (resource: string) => `held-record:${resource}`;

interface HeldRecord { grant: string; at: number; json: string }
interface Store { get(key: string): Promise<unknown>; put(key: string, value: unknown): Promise<void>; delete(key: string): Promise<unknown> }

export class HeldRecords {
  /** Counts writes, so a read that began before a write never puts the older value back. */
  private writes = new Map<string, number>();
  private asking = new Map<string, Promise<unknown>>();
  constructor(private readonly store: Store, private readonly now: () => number = Date.now) {}

  private turn(resource: string): number { return this.writes.get(resource) ?? 0; }

  private async keep(resource: string, grant: string, data: unknown, turn: number): Promise<void> {
    const json = JSON.stringify(data ?? null);
    if (this.turn(resource) !== turn) return;
    if (json.length > HELD_MAX_CHARS) { await this.store.delete(keyOf(resource)); return; }
    await this.store.put(keyOf(resource), { grant, at: this.now(), json } satisfies HeldRecord);
  }

  /** The write, with the copy dropped before it and what the vault accepted kept after it. */
  async write(resource: string, grant: string, data: unknown, send: () => Promise<void>): Promise<void> {
    if (!HELD_RECORDS.has(resource)) return send();
    this.writes.set(resource, this.turn(resource) + 1);
    await this.store.delete(keyOf(resource));
    await send();
    const turn = this.turn(resource) + 1; // a read that began while the vault was writing may hold either value
    this.writes.set(resource, turn);
    await this.keep(resource, grant, data, turn);
  }

  async read(resource: string, grant: string, ask: () => Promise<unknown>, defer: (work: Promise<unknown>) => void): Promise<unknown> {
    if (!HELD_RECORDS.has(resource)) return ask();
    const held = (await this.store.get(keyOf(resource))) as HeldRecord | undefined;
    const age = held ? this.now() - held.at : Infinity;
    if (!held || held.grant !== grant || age >= HELD_MAX_MS || age < 0) return this.fetch(resource, grant, ask);
    if (age >= HELD_REFRESH_MS) defer(this.fetch(resource, grant, ask).catch(() => undefined));
    return JSON.parse(held.json) as unknown;
  }

  /** One question to the vault at a time per record and grant; a refusal ends the copy, a busy vault does not. */
  private fetch(resource: string, grant: string, ask: () => Promise<unknown>): Promise<unknown> {
    const key = `${resource}|${grant}|${this.turn(resource)}`;
    const going = this.asking.get(key);
    if (going) return going;
    const turn = this.turn(resource);
    const work = (async () => {
      try {
        const data = await ask();
        await this.keep(resource, grant, data, turn);
        return data;
      } catch (e) {
        if (!/throttled|rate-limited/i.test(e instanceof Error ? e.message : String(e))) await this.store.delete(keyOf(resource));
        throw e;
      }
    })().finally(() => this.asking.delete(key));
    this.asking.set(key, work);
    return work;
  }
}
