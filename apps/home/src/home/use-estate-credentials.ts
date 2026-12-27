// The React side of estate-credentials-client.ts. A file of its own: server routes reach the client module through
// home/onboarding.ts, and Next refuses a hook there.
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { latestEstateCredentials, requestEstateCredentials, subscribeEstateCredentials, type EstateCredentialsRead } from './estate-credentials-client';

/**
 * The estate's credentials for this session. `connect` makes the request when the component mounts (the Credentials
 * page: opening it is a connection); without it the hook only shows what a request elsewhere found, and asks once
 * with `status` if none has been made.
 */
export function useEstateCredentials(token: string | null, connect = false): { read: EstateCredentialsRead | null; refresh: (action?: 'connect' | 'status') => Promise<EstateCredentialsRead | null> } {
  const read = useSyncExternalStore(subscribeEstateCredentials, () => latestEstateCredentials(token), () => null);
  useEffect(() => {
    if (!token) return;
    // Sign-in asked a moment ago: use that answer rather than asking the estate twice in one page load.
    void requestEstateCredentials(token, connect ? 'connect' : 'status', connect ? 5_000 : Number.MAX_SAFE_INTEGER);
  }, [token, connect]);
  const refresh = useCallback(async (action: 'connect' | 'status' = 'connect') => (token ? requestEstateCredentials(token, action) : null), [token]);
  return { read, refresh };
}
