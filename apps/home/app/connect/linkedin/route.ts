import { makeEnv } from '../../_lib/env';
import { startOrReview } from '../../../server/connect/linkedin';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = (request: Request) => startOrReview({ request, env: makeEnv() });
