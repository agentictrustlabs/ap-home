export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
import { onPersonPage, personPageEnv, resolvePersonLabel } from '../../server/person-page';

// A person's public page, reached by the rewrite of "/" on their own host (src/lib/agent-web-rewrites.mjs). Asked for
// at any other host, or in a build that names no app for it, it is not found.
const answer = (request: Request) => { const env = personPageEnv(); return onPersonPage(request, env, resolvePersonLabel(env.RPC_URL)); };
export { answer as GET, answer as HEAD };
