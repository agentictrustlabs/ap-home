// Transport for private Worker service bindings. The runtime never mounts these
// handlers on the public router. Every action still authenticates its own scope.
const paths = {
  trust: ['/facet', '/status', '/grant', '/owner'],
  holder: ['/open', '/mailbox-status', '/proof', '/authorize', '/present', '/approve-badge'],
  sponsor: ['/quote', '/settle', '/reconcile'],
};
const noStore = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

export async function privateCredentialJson(input: Request | Response, maxBytes = 131072): Promise<unknown> {
  const size = input.headers.get('content-length');
  if (!input.body || !/^application\/json(?:;|$)/i.test(input.headers.get('content-type') ?? '') ||
      (size !== null && (!/^\d+$/.test(size) || Number(size) > maxBytes))) throw Error('credential_service_refused');
  const reader = input.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let length = 0, text = '';
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) throw Error('credential_service_refused');
      text += decoder.decode(value, {stream:true});
    }
    return JSON.parse(text + decoder.decode());
  } catch {
    await reader.cancel().catch(() => undefined);
    throw Error('credential_service_refused');
  } finally {
    reader.releaseLock();
  }
}

export function privateCredentialService(
  host: keyof typeof paths,
  run: (path: string, body: Record<string,unknown>, headers: Headers) => Promise<unknown>,
) {
  const prefix = 'https://' + host + '.internal';
  return {
    async fetch(request: Request): Promise<Response> {
      try {
        const path = request.url.slice(prefix.length);
        if (request.method !== 'POST' || request.url !== prefix + path || !paths[host].includes(path) ||
            ['authorization','cookie','origin','sec-fetch-site'].some(k => request.headers.has(k))) throw Error();
        const body = await privateCredentialJson(request);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error();
        const result = await run(path, body as Record<string,unknown>, request.headers);
        if (!result || typeof result !== 'object' || Array.isArray(result)) throw Error();
        return Response.json(result, {headers:noStore});
      } catch {
        return Response.json({state:'refused'}, {status:403, headers:noStore});
      }
    },
  };
}
