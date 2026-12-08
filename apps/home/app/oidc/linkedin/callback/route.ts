import { makeEnv } from '../../../_lib/env';
import { finishLinkedIn } from '../../../../server/connect/linkedin';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = (request: Request) => finishLinkedIn({ request, env: makeEnv() });
