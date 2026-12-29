import { makeEnv } from '../../../_lib/env';
import { appAccess, refused } from '../../../../server/connect/app-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try { return await appAccess({ request, env: makeEnv() }); }
  catch { return refused(); }
}
