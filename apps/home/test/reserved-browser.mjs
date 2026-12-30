// Real session gate, provider, portal and private controls. Any call into
// ordinary authentication or deployed-only services fails the test.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const home = new URL('../',import.meta.url);
const { build } = createRequire(createRequire(new URL('../../package.json',home)).resolve('tsx'))('esbuild');

export async function browserBundle() {
  const { outputFiles } = await build({
    stdin:{resolveDir:fileURLToPath(home),loader:'tsx',contents:`
      import { createRoot } from 'react-dom/client';
      import { EmailAuthCard } from './src/components/portal/EmailAuthCard';
      import { PrivateAgentSignIn } from './src/components/PrivateAgentSignIn';
      import { ReservedSecurity } from './src/components/portal/ReservedSections';
      import { PortalFrame } from './src/components/portal/PortalFrame';
      import { ReservedGate, PersonPageGuard, withPersonalSection } from './src/components/portal/AgentHome';
      import { WorkspaceAccess } from './app/workspace-access/workspace-access';
      import { SessionProvider, useSession } from './src/context/session';
      import HomeDashboard from './app/(portal)/page';
      const ordinary = () => { throw Error('Ordinary page mounted in a reserved session'); };
      const routes = {'/':HomeDashboard, '/security':()=> <ReservedSecurity session={useSession().reserved}/>,
        '/profile':()=> <h1>Profile</h1>, '/library':withPersonalSection('note',ordinary)};
      function RoutedPage() {
        const {reserved, session, profile, agentAddress, agentDeployed} = useSession();
        if (!reserved || session || profile || reserved.agent!==agentAddress || agentDeployed)
          throw Error('Private and normal sessions crossed');
        const Page=routes[location.pathname]??ordinary;
        return <Page/>;
      }
      const root = createRoot(document.getElementById('root'));
      root.render(location.pathname === '/workspace-access' ? <WorkspaceAccess/> :
        document.body.hasAttribute('data-reserved') ? <ReservedGate><PortalFrame><PersonPageGuard><RoutedPage/></PersonPageGuard></PortalFrame></ReservedGate>
        : location.pathname === '/' ? <SessionProvider><EmailAuthCard/></SessionProvider> : <PrivateAgentSignIn/>);
    `},
    platform:'browser',bundle:true,write:false,jsx:'automatic',loader:{'.css':'empty'},
    define:{'process.env.NODE_ENV':'"production"','process.env':'{}'},
    plugins:[{name:'fixtures',setup(b) {
      b.onResolve({filter:/^(next\/(link|navigation))$/},()=>({path:'router',namespace:'test-router'}));
      b.onLoad({filter:/.*/,namespace:'test-router'},()=>({resolveDir:fileURLToPath(home),loader:'tsx',contents:`
        export default function Link({prefetch,...props}){ return <a {...props}/>; }
        export const usePathname=()=>location.pathname, useSearchParams=()=>new URLSearchParams(location.search);
      `}));
      b.onResolve({filter:/\/(WorkingBar|onboarding|connect-client|chain-ready|domain|whitelabel\/config|passkey|chain|wallet|remote-signer|server-client|estate-credentials-client|sso-cookie|oidc-clients|ensure-playbook|persona-custody|treasury-birthright|naming-price|rooted-naming|home-routing|reverse-name|PersonalEmailCredentials|CredentialRequests|TodayView|stewardship|AgentSwitcher|AlertBell|use-avatar|csrf)$/},
        x=>x.path.startsWith('.') ? {path:'fixture',namespace:'test'} : undefined);
      b.onLoad({filter:/.*/,namespace:'test'},()=>({contents:`
        function forbidden(){ window.unexpectedOrdinary=true; throw Error('Unexpected ordinary Home session or deployment'); }
        export const WorkingBar=()=>null, PersonalEmailCredentials=forbidden, CredentialRequests=forbidden, TodayView=()=>null, AgentSwitcher=forbidden, AlertBell=forbidden, useOwnPhoto=forbidden, useAvatar=()=>null,
          AUD='fixture', cacheConnectionCustodian=forbidden, declareEstate=forbidden, listManagedAgents=forbidden,
          exchangeCode=forbidden, estateCredentialsBegun=forbidden, finishEstateCredentials=forbidden,
          requestEstateCredentials=forbidden, parseAgentSubdomain=forbidden, setSsoCookie=()=>window.performSetup ? undefined : forbidden(), // only once the account is set up
          readSsoCookie=()=>null, clearSsoCookie=forbidden, isAllowedRelyingOrigin=forbidden,
          clientAllowsRedirect=(client,uri)=>client.redirect_uris.includes(uri), clientAllowsTemplate=(client,t)=>client.allowed_delegation_templates.includes(t), getClient=id=>id==='church'?{client_id:id,name:'Church',redirect_uris:['https://church.example/'],allowed_scopes:['openid','agent'],allowed_delegation_templates:['site-login'],delegate:'0x'+'d'.repeat(40)}:null,
          ensurePlaybook=forbidden, activateInteractionsIfNeeded=forbidden, activateVaultIfNeeded=forbidden,
          flushPendingPlaneGrants=forbidden, personPlanesInPlace=forbidden, moveStewardedAgents=forbidden,
          refreshStewardedGrantCoverage=forbidden, resolveVia=forbidden, isDemoCustodyHome=forbidden,
          ensurePersonTreasury=forbidden,isPricedTld=forbidden,namesRoot=forbidden,OWNER_CHOOSES_HOME_ROUTE=false,
          PRIVATE_HOME_CREDENTIALS=true, ESTATE_NAME='fixture', NEW_PERSON_TLD='person', EXPLORER='',
          reverseAgentName=forbidden, stewardedThings=()=>[], csrfHeaders=forbidden, ensureCsrfToken=forbidden,
          secureHomeNoName=async (auth, opts)=>window.performSetup ? window.performSetup(auth,opts) : forbidden(),
          personPlanesComing=forbidden,signHashFor=forbidden,
          DEPLOYMENT_EPOCH='fixture1',
          storageWithDeploy=forbidden,bootstrapWithPasskey=forbidden,bootstrapWithWallet=forbidden,deriveEoaSa=forbidden,
          derivePasskeySa=forbidden,isAgentDeployed=forbidden,passkeyLogin=forbidden,siweLogin=forbidden,
          addPasskeyCredential=forbidden,claimName=forbidden,fetchProfile=async token=>window.profile ? window.profile(token) : forbidden(),chainReady=()=>{},
          CENTRAL_AUTH_DOMAIN='home.example.test', CONNECT_DOMAIN='home.example.test', nameLabel=forbidden,
          whitelabel={brand:{name:'Home',community:'Community'},services:{devices:true,connectedApps:true},copy:{portalYouLabel:'Person',portalManageHeading:'Manage'},footer:{credit:'',links:[]},onboarding:{credentialMethods:['email']}},
          loadPasskey=()=>null,registerPasskey=forbidden,signWithPasskey=forbidden,
          CHAIN_ID=34348,connectWallet=forbidden,personalSign=forbidden,remoteSignerActive=()=>false,
          isRemotePersonaSession=()=>false;
      `}));
    }}],
  });
  return outputFiles[0].text;
}
