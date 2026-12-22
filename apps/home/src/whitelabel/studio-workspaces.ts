// The estate operator configures public client data at deployment. Never accept client grants from a URL or a workspace.
import type { RelyingApp } from './schema';

export function studioWorkspaces(raw: string | undefined, home: string, runtime: string, chain: string, existing: readonly RelyingApp[]): RelyingApp[] {
  if (!raw?.trim()) return [];
  const host = /^([a-z][a-z0-9-]{1,30})-runtime\.([a-z0-9-]+)\.workers\.dev$/.exec(runtime);
  const invalid = () => { throw Error('Invalid estate workspace registration. Check NEXT_PUBLIC_AP_WORKSPACES against the Home and runtime.'); };
  if (!host || !/^https:\/\/[a-z0-9.-]+$/.test(home) || !/^[1-9]\d*$/.test(chain)) return invalid();
  const [, estate, account] = host;
  let registry;
  try { registry = JSON.parse(raw); } catch { return invalid(); }
  if (registry?.home !== home || registry.chain !== Number(chain) || registry.estate !== estate ||
      !Array.isArray(registry.clients) || registry.clients.length > 64) return invalid();
  const used = new Set(existing.map(c => c.client_id));
  const keys = new Set<string>();
  return registry.clients.map((entry: unknown): RelyingApp => {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).sort().join(',') !== 'delegate,name') return invalid();
    const { name, delegate } = entry as Record<string, unknown>;
    if (typeof name !== 'string' || !/^[a-z][a-z0-9-]{1,29}[a-z0-9]$/.test(name) ||
        typeof delegate !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(delegate) || /^0x0{40}$/.test(delegate) ||
        keys.has(delegate.toLowerCase())) return invalid();
    const id = 'ws-' + estate + '-' + name;
    if (used.has(id) || (name + '-web-' + estate).length > 63) return invalid();
    used.add(id);
    keys.add(delegate.toLowerCase());
    const worker = (app: string) => 'https://' + name + '-' + app + '-' + estate + '.' + account + '.workers.dev';
    return {
      client_id: id, name, delegate: delegate as `0x${string}`,
      redirect_uris: [worker('web') + '/', 'http://127.0.0.1:8794/'],
      home_api_bearer: ['related-orgs'], allowed_scopes: ['openid', 'agent'],
      allowed_delegation_templates: ['site-login', 'workspace-create', 'service-agent-wire'],
      serviceAgentConfig: { a2aBase: worker('a2a') },
    };
  });
}
