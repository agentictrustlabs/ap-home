import { CompactEncrypt, compactDecrypt, exportJWK, generateSecret, importJWK } from 'jose';
import type { AppGrant } from './app-grants';
import { parsePortableGrant, type PortableGrant } from './portable-grant-client';

const TYPE = 'ap-home-app-grant+jwe';
export const MAX_FILE_BYTES = 64 * 1024;

// Present the primary and any companion ask separately. Only the selected
// signed permission travels. A shared delegate never carries an app name.
export function transferChoices(person: string, rows: AppGrant[]): PortableGrant[] {
  const choices = new Map<string, PortableGrant>();
  for (const row of rows) {
    for (const candidate of [
      { template: row.template, ref: row.ref, delegation: row.delegation },
      ...(row.askDelegation ? [{ template: 'ask-as-me', ref: row.ask?.ref, delegation: row.askDelegation }] : []),
    ]) {
      const parsed = parsePortableGrant(person.toLowerCase(), candidate);
      if (!parsed || parsed.until <= Date.now()) continue;
      if (!parsed.client.shared && parsed.client.clientId !== row.clientId) continue;
      choices.set(parsed.restore.ref, parsed);
    }
  }
  return [...choices.values()];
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
