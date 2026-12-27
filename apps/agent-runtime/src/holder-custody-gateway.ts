// A holder signer gets exactly one private custody service and one reviewed
// key. The federation's custody service still checks the workload and its
// authority before reaching AKCS. Keep the signed request bytes unchanged.
interface GatewayEnv {
  HOLDER_AKCS: string;
  CUSTODY: { fetch(request: Request): Promise<Response> };
}

const origin = 'https://email-kms.agenticprimitives.net';
const deny = (status = 404) => new Response(null, { status, headers: { 'cache-control': 'no-store' } });

export default {
  async fetch(request: Request, env: GatewayEnv): Promise<Response> {
    try {
      const access = JSON.parse(env.HOLDER_AKCS);
      if (Object.keys(access).sort().join(' ') !== 'baseUrl keyId tenantId' ||
          access.baseUrl !== origin || access.tenantId !== 'ap1-email-holder-v1' ||
          typeof access.keyId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(access.keyId) ||
          request.headers.get('x-akcs-tenant-id') !== access.tenantId ||
          !request.headers.get('authorization')?.startsWith('Bearer ')) return deny();

      const path = request.method === 'GET' ? 'public-key' : request.method === 'POST' ? 'sign' : null;
      if (!path || request.url !== origin + '/v1/keys/' + access.keyId + '/' + path) return deny();

      const result = await env.CUSTODY.fetch(new Request(request, { redirect: 'manual' }));
      return result.redirected || (result.status >= 300 && result.status < 400) ? deny(502) : result;
    } catch {
      return deny(503);
    }
  },
};
