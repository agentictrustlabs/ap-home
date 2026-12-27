import { makeEnv } from '../../_lib/env';
import { accountBadge } from '../../../server/connect/account-badge';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = (request: Request) => accountBadge({ request, env: makeEnv() });
