import { workspaceRequest, workspaceReview, workspaceReply, type WorkspaceRequest } from '@ap-home/shared/workspace-session';

export function consentInput(search: string) {
  const query = new URLSearchParams(search);
  const id = query.get('client_id') ?? '';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(id)) throw Error('Unknown workspace');
  if (query.size === 1) return { id, request: null };
  const fields = Object.fromEntries(query);
  if (Object.keys(fields).length !== query.size) throw Error('Duplicate parameter');
  return { id, request: workspaceRequest.parse(fields) };
}

export function checkReview(request: WorkspaceRequest, result: unknown, now = Date.now()) {
  const review = workspaceReview.parse(result);
  if (!review.clientName.trim() || review.origin !== new URL(request.redirect_uri).origin ||
      review.expires * 1000 <= now || review.expires * 1000 > now + 900_000)
    throw Error('Review unavailable');
  return review;
}

// Even a malformed response from Home must not turn this screen into an open redirect.
export function approvedRedirect(request: WorkspaceRequest, result: unknown) {
  const reply = workspaceReply.parse(result);
  if ('redirect' in reply) {
    const url = new URL(reply.redirect);
    if (url.origin + url.pathname === request.redirect_uri && !url.username && !url.password && !url.hash &&
        url.searchParams.size === 2 && url.searchParams.get('state') === request.state &&
        /^0x(?!0{64}$)[a-f0-9]{64}$/.test(url.searchParams.get('code') ?? '')) return url.href;
  }
  throw Error('Return address did not match');
}
