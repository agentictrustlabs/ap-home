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
  const sites = new Set<string>();
  return registry.clients.map((entry: unknown): RelyingApp => {
    const fields = entry && typeof entry === 'object' ? Object.keys(entry).sort().join(',') : '';
    if (fields !== 'delegate,name' && fields !== 'delegate,name,site') return invalid();
    const { name, delegate, site } = entry as Record<string, unknown>;
    // `site`: a host of the operator's own where the workspace's page also answers (its Worker claims the domain).
    // A host and nothing else: no scheme, port or path, never the Home's own host, never one another workspace has.
    if (site !== undefined && (typeof site !== 'string' || site.length > 253 || !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(site) ||
        'https://' + site === home || site.endsWith('.workers.dev') || sites.has(site))) return invalid();
    if (typeof site === 'string') sites.add(site);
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
      redirect_uris: [...(typeof site === 'string' ? ['https://' + site + '/'] : []), worker('web') + '/', 'http://127.0.0.1:8794/'],
      home_api_bearer: ['related-orgs'], allowed_scopes: ['openid', 'agent'],
      // org-create: a workspace that serves many organizations (one team site for many teams) asks the Home to
      // create each one for its founder, who becomes its steward. It grants the workspace nothing over the new
      // organization's records; that is a separate, signed grant.
      allowed_delegation_templates: ['site-login', 'workspace-create', 'org-create', 'service-agent-wire'],
      serviceAgentConfig: { a2aBase: worker('a2a') },
    };
  });
}
