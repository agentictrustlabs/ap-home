export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// This manifest is public. Serve only approved, authored or synthetic sets (src/evals/README.md).
import manifest from '../../../src/evals/sets/manifest.json';

export const GET = () => Response.json(manifest, { headers: { 'cache-control': 'public, max-age=300' } });
