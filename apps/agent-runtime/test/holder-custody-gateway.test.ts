import { expect, it, vi } from 'vitest';
import gateway from '../src/holder-custody-gateway';

const access = {
  baseUrl: 'https://email-kms.agenticprimitives.net',
  tenantId: 'ap1-email-holder-v1',
  keyId: '12345678-89ab-cdef-0123-123456789abc',
};
const key = access.baseUrl + '/v1/keys/' + access.keyId;
const post = (suffix = '/sign', tenant = access.tenantId) => new Request(key + suffix, {
  method: 'POST', body: '{"proof":1}', headers: { 'x-akcs-tenant-id': tenant, authorization: 'Bearer fixture' },
});

it('forwards only the reviewed holder key to the private custody binding with signed bytes intact', async () => {
  const fetch = vi.fn(async (request: Request) => {
    expect(request.redirect).toBe('manual');
    expect(request.headers.get('authorization')).toBe('Bearer fixture');
    if (request.method === 'POST') expect(await request.text()).toBe('{"proof":1}');
    return new Response(null, { status: 204 });
  });
  const env = { HOLDER_AKCS: JSON.stringify(access), CUSTODY: { fetch } };
  expect((await gateway.fetch(post(), env)).status).toBe(204);
  expect((await gateway.fetch(new Request(key + '/public-key', { headers: post().headers }), env)).status).toBe(204);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('refuses mixed tenants, keys, operations and destinations and never follows redirects', async () => {
  const fetch = vi.fn(async () => Response.redirect('https://other.invalid'));
  const env = { HOLDER_AKCS: JSON.stringify(access), CUSTODY: { fetch } };
  for (const request of [post('/sign', 'commons-email-v1'), post('/public-key'), post('/sign?x=1'),
      new Request(key.replace('12345678','87654321') + '/sign', post()),
      new Request('https://other.invalid/sign', post())]) {
    expect((await gateway.fetch(request, env)).status).toBe(404);
  }
  expect(fetch).not.toHaveBeenCalled();
  expect((await gateway.fetch(post(), env)).status).toBe(502);
  expect(fetch).toHaveBeenCalledTimes(1);
});
