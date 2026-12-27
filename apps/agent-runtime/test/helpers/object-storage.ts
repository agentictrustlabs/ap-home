// A Durable Object's key-value storage as a map, for the ledger tests (evidence/object-ledger.ts `LedgerStorage`).
import type { LedgerStorage } from '../../src/evidence/object-ledger.js';

export function mapStorage(): LedgerStorage & { map: Map<string, unknown>; alarm: number | null } {
  const map = new Map<string, unknown>();
  const storage = {
    map, alarm: null as number | null,
    get: async <T>(key: string) => map.get(key) as T | undefined,
    put: async (key: string, value: unknown) => { map.set(key, structuredClone(value)); },
    delete: async (key: string) => map.delete(key),
    list: async <T>() => new Map(map) as Map<string, T>,
    getAlarm: async () => storage.alarm,
    setAlarm: async (at: number) => { storage.alarm = at; },
  };
  return storage;
}
