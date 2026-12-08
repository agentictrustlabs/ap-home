import { onRequestPost } from '../../../server/connect/session-status';
import { makeEnv } from '../../_lib/env';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = (request: Request) => onRequestPost({ request, env: makeEnv() });
