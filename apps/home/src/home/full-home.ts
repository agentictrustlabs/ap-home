// Loaded only after the person explicitly approves deployment. The private
// session is never stored or handed to the normal Home or to a relying app.
import { buildMessage } from '@agenticprimitives/connect-auth/siwe';
import type { Hex } from 'viem';
import { CHAIN_ID, DEPLOYMENT_EPOCH } from '../lib/chain';
import { PRIVATE_AGENT_PATH, SETUP_SIWE_STATEMENT } from '../lib/private-sign-in';
import { loadPasskey, signWithPasskey } from '../lib/passkey';
import { connectWallet, personalSign } from '../lib/wallet';
import { isRemotePersonaSession, remoteSignerActive } from '../lib/remote-signer';
import { setupCall, closePrivateSession, type ReservedSession } from './private-sign-in';
import { bootstrapWithPasskey, bootstrapWithWallet, derivePasskeySa, deriveEoaSa,
  fetchProfile, isAgentDeployed, passkeyLogin, siweLogin } from '../connect-client';
import { secureHomeNoName, storageWithDeploy } from './onboarding';
import { setSsoCookie } from '../lib/sso-cookie';
import { afterSetup } from '../lib/app-return';
import { SESSION_KEY, forgetActingAsReturn } from '../context/session';

const fail = (): never => { throw Error('full_home_setup_unconfirmed'); };

async function deployDevice({ agent, method }: ReservedSession, progress: (s:string)=>void, callData?: Hex) {
  const check = (r: Record<string, unknown>) => {
    if (r.status !== 'setup' || r.agent !== agent || r.method !== method || Object.keys(r).length !== 3) fail();
  };
  if (remoteSignerActive() || isRemotePersonaSession()) return fail();
  if (method === 'passkey') {
    const key = loadPasskey();
    if (!key || (await derivePasskeySa(key, 0n)).toLowerCase() !== agent) return fail();
    const { aud, challenge } = await setupCall(agent, 'passkey-challenge');
    if (typeof aud !== 'string' || !aud || typeof challenge !== 'string' || !/^0x[0-9a-f]{64}$/.test(challenge)) return fail();
    check(await setupCall(agent, 'passkey', { credentialIdDigest:key.credentialIdDigest,
      pubKeyX:key.pubKeyX.toString(), pubKeyY:key.pubKeyY.toString(), challenge, aud,
      signature:await signWithPasskey(challenge as Hex) }));
    return bootstrapWithPasskey(key, progress, callData, agent);
  }
  if (method !== 'siwe-eoa') return fail();
  const address = await connectWallet(true);
  if ((await deriveEoaSa(address, 0n)).toLowerCase() !== agent) return fail();
  const { aud, nonce } = await setupCall(agent, 'nonce');
  if (typeof aud !== 'string' || !aud || typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce)) return fail();
  const message = buildMessage({domain:location.host,address,uri:location.origin+PRIVATE_AGENT_PATH,
    chainId:CHAIN_ID,nonce,statement:SETUP_SIWE_STATEMENT});
  check(await setupCall(agent, 'siwe', { message, signature:await personalSign(address, message), aud }));
  return bootstrapWithWallet(address, progress, callData, agent);
}

/** Google confirms the person on its own page, so approval and deployment are two visits to Home in one tab. The mark only
 *  tells the second visit to continue; Home's server decides whether it may. */
const GOOGLE_MARK = 'ap:google-setup';
export async function confirmWithGoogle(agent: Hex) {
  const { url } = await setupCall(agent, 'google-setup', {action:'start'});
  if (typeof url !== 'string' || new URL(url).origin !== 'https://accounts.google.com') return fail();
  sessionStorage.setItem(GOOGLE_MARK, agent);
  window.location.assign(url);
}
export function googleConfirmed(agent: Hex): boolean {
  const marked = sessionStorage.getItem(GOOGLE_MARK) === agent;
  sessionStorage.removeItem(GOOGLE_MARK);
  return marked;
}

export async function setUpFullHome(session: ReservedSession, email: string, otp: string, progress: (s:string)=>void) {
  const { method, agent } = session;
  let token: string;
  if (method === 'email' || method === 'google') {
    const r = method === 'google' ? await setupCall(agent, 'google-setup', {action:'finish'})
      : await setupCall(agent, 'email/verify', {email:email.trim().toLowerCase(), otp:otp.trim()});
    if (r.status !== 'issued' || r.via !== method || r.custody !== true || r.agent !== agent ||
        r.setup !== true || typeof r.token !== 'string' || !r.token) return fail();
    token = r.token;
    progress('Deploying this agent and preparing its vault…');
    const result = await secureHomeNoName({ token }, { reservedEmailAgent:agent, reservedVia:method });
    if (!result.ok || result.home.address.toLowerCase() !== agent) return fail();
  } else {
    const storage = await storageWithDeploy(agent);
    const result = await deployDevice(session, progress, storage.callData);
    if (!result.ok || result.agent.toLowerCase() !== agent) return fail();
    progress('Checking deployment…');
    for (let attempt = 0; !await isAgentDeployed(agent); attempt++) {
      if (attempt >= 10) return fail();
      await new Promise(resolve=>setTimeout(resolve, 1000));
    }
    progress('Confirm sign-in to your deployed agent.');
    const login = method === 'passkey' ? await passkeyLogin(false) : await siweLogin();
    if (login.status !== 'issued') return fail();
    token = login.token;
    progress('Preparing your vault…');
    await storage.store(method === 'passkey' ? 'passkey' : 'wallet', { token });
  }
  progress('Confirming your Home…');
  const profile = await fetchProfile(token);
  if (!profile?.deployed || profile.deployedError || profile.agent.toLowerCase() !== 'eip155:'+CHAIN_ID+':'+agent) return fail();
  await closePrivateSession(agent).catch(()=>undefined); // deployed accounts cannot use the old reservation
  forgetActingAsReturn();
  const via = method === 'siwe-eoa' ? 'wallet' : method;
  localStorage.setItem(SESSION_KEY, JSON.stringify({token, via, deploymentEpoch:DEPLOYMENT_EPOCH}));
  setSsoCookie(token, via); // an app's request page reads the sign-in here, as after any other sign-in
  window.location.replace(afterSetup());
}
