// THE STAMP ON A CALL FROM THE RUNTIME TO THE VAULT, WITHOUT TWO TRIPS TO THE KEY SERVICE (Ring 0 spec 466 L38).
//
// Every vault call is stamped by the caller and the stamp is recomputed by the vault. Both used to ask the key service
// each time: 110 to 270 ms, twice, on a call whose record takes 10 ms to read. Now each side asks it once per
// ten-minute window for that window's key, and stamps with it in memory.
//
// What does not change: the root key never leaves the key service; only a caller the service answers can get a window's
// key, and it could already ask for any stamp; the stamp covers the same bytes (audience, service, route, nonce, time,
// body digest); the vault still bounds the clock and spends every nonce once. The window comes from the stamp's own
// time, so both sides name the same key without agreeing on anything else.
import type { buildMacProvider } from '@agenticprimitives/key-custody';

type MacProvider = Pick<ReturnType<typeof buildMacProvider>, 'generateMac' | 'keyVersion'>;
type MacInput = Parameters<NonNullable<MacProvider['generateMac']>>[0];

export const MAC_WINDOW_MS = 10 * 60_000;
/** The first word of the text a window's key is made from. A stamp's own text starts differently, so neither is ever
 *  the other. */
export const MAC_WINDOW_VERSION = 'ap-home-service-mac-window-v1';
export const MAC_WINDOW_KEY_ID = 'window-v1';

const MOST = 8;
const kept = new Map<string, CryptoKey>();

/** What makes the root key: two deployments, or two secrets, in one isolate never share a window's key. */
export const macRootOf = (env: object): string => {
  const e = env as { AKCS_TENANT_ID?: string; AKCS_BASE_URL?: string; A2A_MAC_SECRET?: string };
  return JSON.stringify([e.AKCS_BASE_URL ?? '', e.AKCS_TENANT_ID ?? '', e.A2A_MAC_SECRET ?? '']);
};

/** A MAC provider for a stamp made at `stampedAt` (ms). `macRoot` is `macRootOf(env)`. */
export function windowMacProvider(root: MacProvider, stampedAt: number, macRoot: string): MacProvider {
  return {
    keyVersion: root.keyVersion,
    async generateMac(input: MacInput) {
      if (!root.generateMac) throw new Error('service mac: provider lacks generateMac');
      if (!Number.isFinite(stampedAt) || stampedAt <= 0) throw new Error('service mac: malformed time');
      const window = Math.floor(stampedAt / MAC_WINDOW_MS);
      const text = [MAC_WINDOW_VERSION, input.audience, input.service, String(window)].join('\n');
      const name = `${macRoot}\n${text}`;
      let key = kept.get(name);
      if (!key) {
        // Only a finished key is shared between requests. A failure is never kept.
        const { mac } = await root.generateMac({ ...input, canonicalMessage: new TextEncoder().encode(text) });
        if (mac.length < 32) throw new Error('service mac: short window key');
        key = await crypto.subtle.importKey('raw', mac as unknown as ArrayBuffer, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
        while (kept.size >= MOST) kept.delete(kept.keys().next().value!);
        kept.set(name, key);
      }
      const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, input.canonicalMessage as unknown as ArrayBuffer));
      return { mac, keyId: MAC_WINDOW_KEY_ID };
    },
  };
}
