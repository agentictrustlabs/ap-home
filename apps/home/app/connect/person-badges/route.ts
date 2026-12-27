import { makeEnv } from '../../_lib/env';
import { personBadges } from '../../../server/connect/org-badges';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = (request: Request) => personBadges({ request, env: makeEnv() });
