import { makeEnv } from '../../_lib/env';
import { orgBadges } from '../../../server/connect/org-badges';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = (request: Request) => orgBadges({ request, env: makeEnv() });
