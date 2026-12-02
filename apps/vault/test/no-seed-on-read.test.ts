// A read never writes the record it reads (audit P1-6, the seed-on-read half). Reading a person's PII or an
// organization's sensitive record that does not exist answers "no record" and leaves the store untouched: a first read
// under read authority must not create, seal and thereafter serve a record nobody wrote.
import { describe, it, expect } from 'vitest';
import { sqliteVault, sqliteAvailable } from './support/sqlite-vault.js';
import { RESOURCE_PERSON_PII, RESOURCE_ORG_SENSITIVE } from '../src/vault.js';

const OWNER = '0x00000000000000000000000000000000000000a1';

describe.skipIf(!sqliteAvailable)('a first read does not create a sensitive record (audit P1-6)', () => {
  it.each([RESOURCE_PERSON_PII, RESOURCE_ORG_SENSITIVE])('reading an absent %s answers null and seals nothing (audit P1-6)', async (resource) => {
    const { vault, sqlite } = sqliteVault();
    expect(await vault.read({ owner: OWNER, resource })).toBeNull();
    const rows = sqlite.prepare('SELECT count(*) AS n FROM vault_objects').get() as { n: number };
    expect(Number(rows.n)).toBe(0);
  });

  it('a written record still reads back (control)', async () => {
    const { vault } = sqliteVault();
    await vault.write({ owner: OWNER, resource: RESOURCE_PERSON_PII, data: { email: 'a@example.test' } } as never);
    expect((await vault.read<{ email: string }>({ owner: OWNER, resource: RESOURCE_PERSON_PII }))?.data.email).toBe('a@example.test');
  });
});
