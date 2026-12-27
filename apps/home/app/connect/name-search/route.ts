import { makeEnv } from '../../_lib/env';
import { onRequestGet, onRequestOptions } from '../../../server/connect/name-search';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = (request: Request) => onRequestGet({ request, env: makeEnv() });
export const OPTIONS = () => onRequestOptions();
