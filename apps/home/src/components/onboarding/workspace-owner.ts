// Receive a workspace sign-in proof once. Never serialize it with the enrollment or navigation URL.
export function workspaceOwner(state: string, redirect: string, registered?: readonly string[]): Promise<string> {
  const opener = window.opener;
  const origin = new URL(redirect).origin;
  if (!opener || !state || !origin.startsWith('https://') || redirect !== origin + '/' || !registered?.includes(redirect))
    throw Error('Open endpoint authorization from the registered workspace page.');
  return new Promise((resolve, reject) => {
    const clear = () => {
      window.removeEventListener('message', receive);
      window.clearTimeout(timer);
    };
    const receive = (event: MessageEvent) => {
      const data = event.data;
      if (event.source !== opener || event.origin !== origin || data?.state !== state ||
          data?.type !== 'AP_WORKSPACE_OWNER' || typeof data.proof !== 'string' || !data.proof) return;
      clear();
      resolve(data.proof);
    };
    const timer = window.setTimeout(() => {
      clear();
      reject(Error('The workspace did not answer. Start authorization again from its page.'));
    }, 15000);
    window.addEventListener('message', receive);
    opener.postMessage({type:'AP_WORKSPACE_READY', state}, origin);
  });
}
