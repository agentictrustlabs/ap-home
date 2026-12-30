// Keep the credential out of unrelated external rewrites and page rendering.
// Layout uses presence alone, and the session broker verifies the real cookie.
export function scopePersonCookie(request) {
  const cookies = request.headers.get('cookie')?.split(';').map(c => c.trim()) ?? [];
  const isPerson = c => c.startsWith('__Host-ap-private=');
  const person = cookies.filter(isPerson);
  if (!person.length) return request;
  const path = new URL(request.url).pathname;
  const headers = new Headers(request.headers);
  if (request.method === 'POST' && path === '/connect/private-agent' ||
      headers.get('x-home-setup') === 'deploy-v1' && /^\/connect\/(?:email\/(?:start|verify)|passkey(?:-challenge)?|siwe|nonce|google-setup)$/.test(path)) {
    return request;
  }
  const approval = /^\/connect\/(?:workspace-session\/(?:list|review|approve|withdraw)|app-access\/(?:prepare|approve|continue|list|withdraw))$/.test(path);
  // The person's own ordinary records before deployment (Ring 0 spec 472 step 2): the same pages a deployed session uses.
  const own = /^\/connect\/(?:library)$/.test(path) && (request.method === 'GET' || request.method === 'POST');
  if ((own || request.method === 'POST' && (approval || /^\/a2a\/interactions\/0x[a-f0-9]{40}\/(?:member\.(?:check|prepare|issue)|profile\.(?:prepare|open|enable|disable|status)|record\.(?:get|put)|memory\.(?:list|remember|forget)|person\.list|personal\.(?:record|grant)|person\.(?:ask|confirm))$/.test(path)))
      && headers.get('x-home-private') === 'reserved-v1') {
    // Preserve duplicates so the runtime rejects ambiguity.
    headers.set('cookie', person.join('; '));
  } else {
    const other = cookies.filter(c => !isPerson(c));
    if (!/^\/(a2a|mcp-bind|wallet-agent|wallet-issuer)(?:\/|$)/.test(path)) other.push('__Host-ap-private=present');
    if (other.length) headers.set('cookie', other.join('; '));
    else headers.delete('cookie');
  }
  return new Request(request, { headers });
}
