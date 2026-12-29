// Shared by Home's private page and the same-origin ceremonies.
import { keepAppRequest } from './app-return';
export const PRIVATE_SIGN_IN_HEADER = 'x-home-private';
export const PRIVATE_SIGN_IN = 'reserved-v1';
export const SETUP_HEADER = 'x-home-setup';
export const SETUP_INTENT = 'deploy-v1';
export const SETUP_SIWE_STATEMENT = 'Sign in to set up full Home. Deployment requires a separate signature.';
export const PRIVATE_AGENT_PATH = '/private-agent';
export const PRIVATE_SIWE_STATEMENT = 'Sign in to your private agent without deployment.';

/** Only this exact reply may move the browser to the cookie-bound session.
 * A refusal must never look like a request to make a new account. */
export function reservedSignIn(result: unknown, ok: boolean, started: number): boolean {
  const r = result as { status?: string; agent?: unknown; error?: string };
  if (r?.status !== 'reserved') {
    if (r?.error === 'private_sign_in_unavailable') throw Error('Private sign-in unavailable. Please try again.');
    return false;
  }
  if (!ok || Object.keys(r).length !== 2 || typeof r.agent !== 'string' || !/^0x(?!0{40}$)[a-f0-9]{40}$/.test(r.agent))
    throw Error('Use private sign-in at /private-agent.');
  try { sessionStorage.setItem(timingKey, String(started)); } catch { /* Timing is optional. */ }
  keepAppRequest(r.agent); // an app that is waiting for this person (app-return.ts)
  signalPrivateChange();
  window.location.replace('/');
  return true;
}

export async function homeSignInOptions(): Promise<{ enabled: boolean; google: boolean }> {
  const r = await fetch('/connect/private-agent', { cache: 'no-store', credentials: 'same-origin', redirect: 'error' });
  const answer = r.ok && await r.json();
  if (typeof answer?.enabled !== 'boolean') throw Error('Could not confirm sign-in options.');
  return { enabled: answer.enabled, google: answer.enabled && answer.google === true };
}

/** Whether the shared social buttons include Google. An account-first Home has its own Google button on its direct page,
 *  and inside an app's window offers Google only once its Google client is set (the server's answer, `ready`). */
export const offersGoogle = (s: { listed: boolean; accountFirst: boolean; direct: boolean; review: boolean; ready: boolean }) =>
  s.listed && (!s.accountFirst || s.review || !s.direct && s.ready);

export async function privateSignInEnabled(): Promise<boolean> {
  return (await homeSignInOptions()).enabled;
}

// A monotonic time point crosses the navigation in this tab. It names no
// person, method, address or challenge. Read and discard it once.
const timingKey = 'ap:private-verification-start';
export const verificationStart = () => performance.timeOrigin + performance.now();
export function verificationElapsed(start?: number) {
  if (start === undefined) {
    try {
      const raw = sessionStorage.getItem(timingKey);
      sessionStorage.removeItem(timingKey);
      if (!raw) return;
      start = Number(raw);
    } catch { return; }
  }
  const elapsed = verificationStart() - start;
  return elapsed >= 0 && elapsed < 900000 ? elapsed : undefined;
}

export function signalPrivateChange() {
  try {
    const channel = new BroadcastChannel('ap:private-session');
    channel.postMessage('changed');
    channel.close();
  } catch { /* Expiry and request checks still apply. */ }
}
