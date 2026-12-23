import { onHomeCredentialTypeGet } from '../../../server/credential-types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Public, digest-addressed resources. Never initialize the session or look up an issuer or holder here.
export const GET = (request: Request) => onHomeCredentialTypeGet(request, process.env);
export const HEAD = GET;
