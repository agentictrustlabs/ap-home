import { onEstateCredentialDocumentGet } from '../../../server/estate-credential-documents';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Public, static documents built from the estate's credential type rows. No session, no issuer or holder lookup.
export const GET = (request: Request) => onEstateCredentialDocumentGet(request, process.env);
export const HEAD = GET;
