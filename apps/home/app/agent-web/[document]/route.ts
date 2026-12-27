export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
import { agentWebEnv, onAgentWebA2a, onAgentWebDocument } from '../../../server/agent-web';

// Ring 0 spec 469 §4 — reached by the rewrites of a personal host's /.well-known/did.json, /.well-known/agent-card.json
// and /api/a2a (src/lib/agent-web-rewrites.mjs).
const answer = async (request: Request, { params }: { params: Promise<{ document: string }> }) => {
  const { document } = await params;
  return document === 'a2a' ? onAgentWebA2a(request, agentWebEnv()) : onAgentWebDocument(request, document, agentWebEnv());
};
export { answer as GET, answer as POST };
