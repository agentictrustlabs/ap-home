export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
import { onIssuerStatusGet } from '../../../server/issuer-publish';
import { makeEnv } from '../../_lib/env';

// Spec 461 §3.3 — the issuer's signed status lists, /status/<facetKeyId>/<purpose>/<n>.
export const GET = async (_request: Request, { params }: { params: Promise<{ path: string[] }> }) =>
  onIssuerStatusGet({ env: makeEnv(), segments: (await params).path });
