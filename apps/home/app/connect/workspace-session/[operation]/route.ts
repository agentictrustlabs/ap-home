import { makeEnv } from '../../../_lib/env';
import { workspaceSession, refused } from '../../../../server/connect/workspace-session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try { return await workspaceSession({ request, env: makeEnv() }); }
  catch { return refused(); }
}
