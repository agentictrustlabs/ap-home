import { CompactEncrypt, compactDecrypt, exportJWK, generateSecret, importJWK } from 'jose';
import type { AppGrant } from './app-grants';
import { parsePortableGrant, type PortableGrant } from './portable-grant-client';
import { whitelabel } from '../whitelabel/config';

const TYPE = 'ap-home-app-grant+jwe';
export const MAX_FILE_BYTES = 64 * 1024;

type Part = 'login' | 'ask' | 'vault' | 'assistant' | 'act' | 'older' | 'other';
type Reason = 'missing' | 'unverified' | 'expired' | 'unsupported' | 'older';
type Excluded = { label: string; part: Part; reason: Reason; count: number };

// Never trust the row's label, or name an app on the strength of a shared key.
function entryLabel(row: AppGrant, index: number) {
  const fallback = 'Entry ' + (index + 1);
  const delegate = row.delegation?.delegate;
  if (typeof delegate !== 'string') return fallback;
  const matches = whitelabel.relyingApps.filter(c =>
    [c.delegate, c.ask_delegate].some(address => address?.toLowerCase() === delegate.toLowerCase()));
  return matches.length === 1 && matches[0]!.client_id === row.clientId ? matches[0]!.name ?? fallback : fallback;
}

// Count the visible source records, including the ones that cannot travel.
// A choice is only a local scope check. The destination still verifies it.
export function reviewTransfer(person: string, rows: AppGrant[], incomplete = false) {
  const choices = new Map<string, PortableGrant>();
  const excluded: Excluded[] = [];
  const now = Date.now();
  let duplicates = 0;
  for (const [index, row] of rows.entries()) {
    if (!row || typeof row !== 'object') { incomplete = true; continue; }
    const label = entryLabel(row, index);
    const grouped = new Map<string, Excluded>();
    const exclude = (part: Part, reason: Reason) => {
      const key = part + '/' + reason;
      const current = grouped.get(key);
      if (current) current.count++;
      else grouped.set(key, { label, part, reason, count: 1 });
    };
    const inspect = (part: Part, wire?: AppGrant['delegation'], ref?: string | null, until?: number | null) => {
      if (!wire?.signature || !ref) return exclude(part, 'missing');
      if (part === 'login' || part === 'ask') {
        const template = part === 'login' ? 'site-login' : 'ask-as-me';
        const parsed = parsePortableGrant(person.toLowerCase(), { template, ref, delegation: wire });
        if (!parsed || (!parsed.client.shared && parsed.client.clientId !== row.clientId)) return exclude(part, 'unverified');
        if (parsed.until <= now) return exclude(part, 'expired');
        if (choices.has(parsed.restore.ref)) duplicates++;
        choices.set(parsed.restore.ref, parsed);
        return;
      }
      if (typeof until === 'number' && until <= now) return exclude(part, 'expired');
      exclude(part, part === 'older' ? 'older' : 'unsupported');
    };
    const primary = row.template === 'site-login' ? 'login' : row.template === 'ask-as-me' ? 'ask'
      : row.template === 'act-as-me' ? 'assistant' : 'other';
    inspect(primary, row.delegation, row.ref, row.validUntil);
    if (row.askDelegation || row.ask || (primary === 'login' && row.terms?.ask)) {
      inspect('ask', row.askDelegation, row.ask?.ref, row.ask?.validUntil);
    }
    if (row.selfVaultGrant || row.vault || row.terms?.selfVault) {
      inspect('vault', row.selfVaultGrant, row.vault?.ref, row.vault?.validUntil);
    }
    for (const [part, entries] of [['act', row.wires], ['older', row.superseded]] as const) {
      if (entries === undefined) continue;
      if (!Array.isArray(entries)) { incomplete = true; continue; }
      for (const entry of entries) inspect(part, entry?.wire, entry?.ref, entry?.validUntil);
    }
    excluded.push(...grouped.values());
  }
  const available = [...choices.values()];
  const destinations = new Set<string>();
  const alternatives = new Set<string>();
  for (const { client } of available) {
    if (destinations.has(client.clientId)) alternatives.add(client.name ?? 'Unnamed app');
    destinations.add(client.clientId);
  }
  return {
    choices: available, alternatives: [...alternatives], excluded, duplicates, incomplete,
    excludedCount: excluded.reduce((sum, entry) => sum + entry.count, 0),
    freshCount: excluded.reduce((sum, entry) => sum + (entry.part !== 'older' &&
      (entry.reason === 'unsupported' || entry.reason === 'expired') ? entry.count : 0), 0),
  };
}

export function transferChoices(person: string, rows: AppGrant[]): PortableGrant[] {
  return reviewTransfer(person, rows).choices;
}

export async function encryptGrant(permission: PortableGrant) {
  const key = await generateSecret('A256GCM', { extractable: true });
  const { k: code } = await exportJWK(key);
  if (!code) throw new Error('Could not generate a transfer code.');
  const file = await new CompactEncrypt(new TextEncoder().encode(JSON.stringify(permission.restore)))
    .setProtectedHeader({ typ: TYPE, alg: 'dir', enc: 'A256GCM' }).encrypt(key);
  return { file, code };
}

export async function openGrant(person: string, file: string, code: string): Promise<PortableGrant | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(code) || file.length > MAX_FILE_BYTES) return null;
  try {
    const key = await importJWK({ kty: 'oct', k: code }, 'A256GCM');
    const { protectedHeader, plaintext } = await compactDecrypt(file, key, {
      keyManagementAlgorithms: ['dir'], contentEncryptionAlgorithms: ['A256GCM'],
    });
    if (protectedHeader.typ !== TYPE) return null;
    const parsed = parsePortableGrant(person.toLowerCase(), JSON.parse(new TextDecoder().decode(plaintext)));
    return parsed && parsed.until > Date.now() ? parsed : null;
  } catch { return null; }
}

export async function restoreGrant(token: string, permission: PortableGrant) {
  const response = await fetch('/connect/app-grants', {
    method: 'POST', redirect: 'error', credentials: 'same-origin', cache: 'no-store',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: permission.client.clientId, restore: permission.restore }),
  });
  if (response.status === 409) return 'conflict';
  if (response.status === 401 || response.status === 403) return 'session';
  if (response.status === 503) return 'storage';
  if (!response.ok) return 'refused';
  const result = await response.json();
  return result.ok && result.restoredRef === permission.restore.ref ? 'saved' : 'refused';
}
