import { makeEnv } from '../../_lib/env';
import { credentialDelivery } from '../../../server/connect/credential-delivery';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = (request: Request) => credentialDelivery({ request, env: makeEnv() });
