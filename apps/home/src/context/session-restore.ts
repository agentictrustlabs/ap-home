/** Restore a persisted session on load only if one exists AND we're not mid Google-redirect
 *  (?code/connect_status) or a site-login enroll (?delegate). Those mint their own.
 *
 *  `org-create` is the exception: Gather (and Field) open it as a SECOND Home trip after
 *  site-login. `?delegate` used to skip restore, so a social member who just granted the
 *  app landed on "Welcome / Continue with Social" with their Home session sitting in
 *  localStorage. Owner-ops reuse the recognized session — restore them. */
export function shouldRestoreFromUrl(
  href: string,
  hasLocalSession: boolean,
  hasSsoCookie: boolean,
): boolean {
  try {
    const u = new URL(href);
    if (u.searchParams.has('code') || u.searchParams.has('connect_status')) return false;
    if (u.searchParams.has('delegate')) {
      const template = u.searchParams.get('delegation_template') ?? u.searchParams.get('template') ?? '';
      if (template !== 'org-create') return false;
    }
    return hasLocalSession || hasSsoCookie;
  } catch {
    return false;
  }
}

interface SavedSession {
  token: string;
  via: string;
  deploymentEpoch?: string;
}

/** An old local copy can outlive a new sign-in on another Home subdomain. Validate each
 * current-epoch credential with Home before using it. Only try a given token once. */
export async function restoreSavedSession<T>(
  local: SavedSession | null, cookie: SavedSession | null, epoch: string | undefined,
  check: (token: string) => Promise<T | null>, preferred?: (profile: T) => boolean,
) {
  let first: (SavedSession & { profile: T; fromCookie: boolean }) | null = null;
  const checked = new Set<string>();
  for (const saved of [local, cookie]) {
    if (!saved?.token || !saved.via || (epoch && saved.deploymentEpoch !== epoch) || checked.has(saved.token)) continue;
    checked.add(saved.token);
    const profile = await check(saved.token);
    if (!profile) continue;
    const verified = { ...saved, profile, fromCookie: saved === cookie };
    if (!preferred || preferred(profile)) return verified;
    first ??= verified;
  }
  return first;
}
