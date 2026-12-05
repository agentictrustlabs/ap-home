import { studioPublicOperations } from '../src/studio-operations.js';

type Service = { binding: string; service: string; entrypoint?: string };
export function studioBindingPresent(services: readonly Service[] = []): boolean {
  return services.some(s => s.binding === 'WANDERWELL_STUDIO' && s.service === 'ap-family' && s.entrypoint === 'StudioProviderOperations');
}

/** Verify discovery and a read on the addressed public A2A door, including when the owner keeps the page private. */
export async function verifyFaithnetStudio(send: typeof fetch = fetch): Promise<void> {
  const provider = 'fairy-shimmers.org';
  const owner = '0xafe7989c4d94fbbbdbaf9eca2fe46daa271eb7e9';
  const endpoint = 'https://edge.faithnet.io/api/a2a/' + provider;
  const options = { redirect:'manual' as const, signal:AbortSignal.timeout(30_000) };
  const card = await send('https://fairy-shimmers-org.faithnet.ai/.well-known/agent-card.json', options);
  if (!card.ok) throw Error('The Fairy Shimmers public Agent Card returned HTTP ' + card.status);
  const dto = await card.json();
  const skills = new Set(dto.skills?.map((s:{id:string}) => s.id));
  if (dto.agentName !== provider || dto.agentAddress?.toLowerCase() !== owner ||
      !dto.supportedInterfaces?.some((i:{url:string; protocolBinding:string}) => i.url === endpoint && i.protocolBinding === 'JSONRPC') ||
      [...studioPublicOperations].some(id => !skills.has(id)))
    throw Error('The registered business agent did not advertise all Studio capabilities.');
  const id = crypto.randomUUID();
  const skill = 'wanderwell.get.studio.provider';
  const response = await send(endpoint, { ...options, signal:AbortSignal.timeout(30_000), method:'POST',
    headers:{'content-type':'application/json','a2a-version':'1.0'},
    body:JSON.stringify({jsonrpc:'2.0', id, method:'SendMessage', params:{message:{messageId:id, role:'ROLE_USER', parts:[{data:{skill,provider}}]}}}),
  });
  if (!response.ok) throw Error('The Studio provider read returned HTTP ' + response.status);
  const body = await response.json();
  const parts = (body.result?.message ?? body.result)?.parts;
  const row = Array.isArray(parts) && parts.find(p => p?.data?.skill === skill)?.data;
  if (body.id !== id || row?.owner?.toLowerCase() !== owner ||
      (row?.error ? row.error.code !== 'provider_unpublished' : row?.result?.provider !== provider))
    throw Error('The business did not return a verified Studio provider receipt.');
}
