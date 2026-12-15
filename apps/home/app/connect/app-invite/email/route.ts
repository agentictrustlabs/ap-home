export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// Allow the membership check and the private message to finish sequentially.
export const maxDuration = 60;
import { onRequestPost, onRequestOptions } from '../../../../server/connect/app-invite';
import { makeEnv } from '../../../_lib/env';
export const POST = (request: Request) => onRequestPost({ request, env: makeEnv() });
export const OPTIONS = () => onRequestOptions();
