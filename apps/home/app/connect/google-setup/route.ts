export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
import { googleSetup } from '../../../server/oidc/google/setup';
import { makeEnv } from '../../_lib/env';

export const POST = (request: Request) => googleSetup({ request, env: makeEnv() });
