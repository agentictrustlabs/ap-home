export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
import { onRequestPost } from '../../../server/connect/demo-steward-approve';
import { makeEnv } from '../../_lib/env';
export const POST = (request: Request) => onRequestPost({ request, env: makeEnv() });
