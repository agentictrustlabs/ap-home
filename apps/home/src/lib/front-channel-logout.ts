import { whitelabel } from '../whitelabel/config';
import { getClient } from './oidc-clients';

/** The apps that receive a front-channel sign-out at their `/sso-logout`: each clears its own origin and bounces back here. A Home with
 *  a verified list walks exactly that (spec 445 §16). Any other Home walks only the apps its operator names, or on a developer's
 *  machine the local ones: an app that does not know a Home cannot return to it. */
export function frontChannelLogouts(here: string): string[] {
  const verified = whitelabel.frontChannelLogout?.[here];
  if (verified) return [...verified];
  const hereHttps = here.startsWith('https:');
  const outs: string[] = [];
  const rpApps = (process.env.NEXT_PUBLIC_LOGOUT_RP_APPS ?? (hereHttps ? '' : 'commons-app,field-app,bible-explorer'))
    .split(',').map((x) => x.trim()).filter(Boolean);
  for (const id of rpApps) {
    const client = getClient(id);
    if (!client) continue;
    for (const uri of client.redirect_uris) {
      try {
        const u = new URL(uri);
        if (hereHttps && u.protocol !== 'https:') continue;
        if (!hereHttps && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') continue;
        outs.push(new URL('/sso-logout', u.origin).toString());
        break;
      } catch {
        /* skip a malformed registered URI */
      }
    }
  }
  return outs;
}

/** The next app to visit after `fc` of them, or null when the page must answer: at the start, at the end, or for a Home whose
 *  apps are not a checked list. `return` is only carried along; the page checks it when the walk is over. */
export function nextLogoutHop(here: string, params: URLSearchParams): string | null {
  const apps = whitelabel.frontChannelLogout?.[here], fc = params.get('fc');
  if (!apps || !fc || !/^[1-9][0-9]?$/.test(fc) || Number(fc) >= apps.length) return null;
  const back = new URL('/logout', here), ret = params.get('return');
  back.searchParams.set('fc', String(Number(fc) + 1));
  if (ret) back.searchParams.set('return', ret);
  const next = new URL(apps[Number(fc)]!);
  next.searchParams.set('return', back.toString());
  return next.toString();
}
