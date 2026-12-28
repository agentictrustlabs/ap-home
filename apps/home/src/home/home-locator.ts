import { CHAIN_ID } from '../lib/chain';
import { ESTATE_NAME, HOME_ORIGIN } from '../lib/domain';
import { OWNER_CHOOSES_HOME_ROUTE } from '../lib/home-routing';
import { verifyHomeLocator, type HomeLocator } from '../lib/home-locator';

export async function readHomeLocator(file: string): Promise<HomeLocator> {
  if (!OWNER_CHOOSES_HOME_ROUTE || window.location.origin !== HOME_ORIGIN) throw Error('wrong_home');
  // Same-origin public keys only. The file stays on this device.
  const response = await fetch('/jwks', { credentials: 'omit', cache: 'no-store', redirect: 'error' });
  if (!response.ok) throw Error('home_keys_unavailable');
  return verifyHomeLocator(file, { home: HOME_ORIGIN, estate: ESTATE_NAME, chainId: CHAIN_ID }, await response.json(),
    Math.floor(Date.now() / 1000));
}

export async function saveHomeLocator(token: string, address: string): Promise<void> {
  const r = await fetch('/connect/home-locator', { method: 'POST', cache: 'no-store', redirect: 'error',
    headers: { authorization: 'Bearer ' + token } });
  if (!r.ok) throw Error('home_locator_unavailable');
  const { locator } = await r.json() as { locator: string };
  if ((await readHomeLocator(locator)).agent !== 'eip155:' + CHAIN_ID + ':' + address.toLowerCase()) throw Error('wrong_agent');
  const url = URL.createObjectURL(new Blob([locator], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'my-home.locator';
  try { a.click(); } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
}
