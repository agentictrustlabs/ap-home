import { expect, it } from 'vitest';
import { queryPairwiseStatus } from '../src/pairwise-status';
import { serveStatus } from '@ap-home/shared/pairwise-status';
const home = 'https://home.example', edge = 'https://edge.example';
const me = '0x1111111111111111111111111111111111111111' as const;
const deps = {
  readSubjectRecord: async () => ({ type: 'ap.pairwise-secret.v1', secret: '0x'+'ab'.repeat(32) }),
  writeSubjectRecord: async () => { throw Error('unexpected write'); },
};
const seen: string[] = [];
const send = (async (url: string, init: RequestInit) => {
  const headers = new Headers(init.headers);
  if (init.body) {
    const body = String(init.body);
    expect(body).not.toContain(me);
    expect(body).not.toContain('local-marker');
    expect(headers.has('authorization') || headers.has('traceparent')).toBe(false);
    headers.set('content-length', String(body.length));
    seen.push(body);
  }
  return serveStatus(new Request(url, { ...init, headers }));
}) as typeof fetch;

it('observes three distinct asks at two domains, with no user or run correlation', async () => {
  seen.length = 0;
  const out = await queryPairwiseStatus(deps, me, home, edge, send);
  expect(new Set(out.receipts).size).toBe(3);
  expect(out.origins).toEqual([home, edge, home]);
  const [first, second, third] = seen;
  const ask = (body: string) => Object.values(JSON.parse(body).params.message.metadata)[0] as any;
  for (const field of [(x: any) => x.asker.pairwise, (x: any) => x.correlation.runRef, (x: any) => x.correlation.intentDigest]) {
    expect(new Set([first, second, third].map(x => field(ask(x!)))).size).toBe(3);
  }
  const body = first!;
  const endpoint = home+'/a2a/pairwise-status';
  for (const altered of [body.replace(home, edge), body.replace('"args":{}', '"args":{"user":"private"}'), body.replace('"id":1', '"id":1,"extra":"private"')]) {
    expect((await send(endpoint, { method: 'POST', body: altered })).status).toBe(400);
  }
  expect((await send(endpoint, { method: 'POST', headers: { cookie: 'sid=private' }, body })).status).toBe(400);
});
it('refuses identical origins, foreign card endpoints, missing responses and failed vault reads', async () => {
  await expect(queryPairwiseStatus(deps, me, home, home, send)).rejects.toThrow();
  await expect(queryPairwiseStatus(deps, me, home, edge, (async () => serveStatus(new Request('https://other.example/a2a/pairwise-status/card'))) as typeof fetch)).rejects.toThrow();
  await expect(queryPairwiseStatus(deps, me, home, edge, (async () => new Response(null, { status: 503 })) as typeof fetch)).rejects.toThrow();
  for (const readSubjectRecord of [async () => { throw Error('read unavailable'); }, async () => ({ secret: 'broken' })]) {
    let writes = 0;
    await expect(queryPairwiseStatus({ readSubjectRecord, writeSubjectRecord: async () => { writes++; return { ok: true }; } }, me, home, edge, send)).rejects.toThrow();
    expect(writes).toBe(0);
  }
});

it('asks workerd for manual redirects and never follows one', async () => {
  let requests = 0;
  const redirect = (async (_url: string, init: RequestInit) => {
    expect(init.redirect).toBe('manual');
    requests++;
    return Response.redirect('https://other.example/', 307);
  }) as typeof fetch;
  await expect(queryPairwiseStatus(deps, me, home, edge, redirect)).rejects.toThrow();
  expect(requests).toBe(1);
});
it('a failed vault status never becomes a missing record', async () => {
  let writes = 0;
  const unavailable = { ...deps, readSubjectRecordStatus: async () => ({ ok: false, data: null }),
    writeSubjectRecord: async () => { writes++; return { ok: true }; } };
  await expect(queryPairwiseStatus(unavailable, me, home, edge, send)).rejects.toThrow();
  expect(writes).toBe(0);
});
