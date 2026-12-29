import { makeEnv } from '../../_lib/env';
import { archiveRefused, privateArchive } from '../../../server/_lib/private-archive';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function POST(request: Request) {
  try { return privateArchive({ request, env: makeEnv() }); }
  catch { return archiveRefused(); }
}
