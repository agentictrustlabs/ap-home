// The estate operator configures public client data at deployment. Never accept client grants from a URL or a workspace.
import type { RelyingApp } from './schema';

export function studioWorkspaces(raw: string | undefined, home: string, runtime: string, chain: string, existing: readonly RelyingApp[], server = 'demo-mcp'): RelyingApp[] {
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
    // The key sets an entry may have. `profileName` may join any of them; nothing else may.
    const shapes = ['delegate,name', 'delegate,name,site', 'delegate,domain,name', 'delegate,domain,name,site',
      'delegate,domain,name,personRecords', 'delegate,domain,name,personRecords,site'];
    if (![...shapes, ...shapes.map(k => [...k.split(','), 'profileName'].sort().join(','))].includes(fields)) return invalid();
    const { name, delegate, site, domain, personRecords, profileName } = entry as Record<string, unknown>;
    // `profileName`: the workspace is told the name the person goes by (their profile name) at sign-in, and the sheet
    // says so. Only `true` opts in; a workspace without it is told nothing but the account and its handle.
    if (profileName !== undefined && profileName !== true) return invalid();
    // `domain`: the workspace keeps its records in the vault of each organization it serves. An organization created
    // from its page grants this workspace's own key that one record family, and nothing else in its vault.
    if (domain !== undefined && (typeof domain !== 'string' || !/^[a-z]{3,40}$/.test(domain))) return invalid();
    // `personRecords`: the workspace also keeps a record of each PERSON in that person's own vault (their own page,
    // say). Each name is one record type of the workspace's `domain`, so it is refused without one; a person who signs
    // in grants this workspace's key those exact types in their vault, and nothing else there. Never a wildcard.
    if (personRecords !== undefined && (typeof domain !== 'string' || !Array.isArray(personRecords) || !personRecords.length || personRecords.length > 8 ||
        personRecords.some(r => typeof r !== 'string' || !/^[a-z]{3,40}$/.test(r)) || new Set(personRecords).size !== personRecords.length)) return invalid();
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
      home_api_bearer: ['related-orgs'], allowed_scopes: ['openid', 'agent', ...(profileName === true ? ['profile'] : [])],
      // org-create: a workspace that serves many organizations (one team site for many teams) asks the Home to
      // create each one for its founder, who becomes its steward. Over the new organization's records the workspace
      // gets only what `org_read_grant` below names, and only when the estate declared a `domain` for it.
      allowed_delegation_templates: ['site-login', 'workspace-create', 'org-create', 'service-agent-wire'],
      serviceAgentConfig: { a2aBase: worker('a2a') },
      // The delegate is this workspace's own key (no two workspaces share one, checked above), so it may hold the grant.
      // The same key holds each person's grant over their own records of the listed types. `with-self-vault`: both
      // digests of the sign-in are fixed for this client, so a repeat sign-in reuses them and approves nothing again.
      ...(Array.isArray(personRecords) ? { self_vault_grant: { server, resources: personRecords.map(r => 'vault:' + domain + '.' + r), ops: ['read', 'write', 'delete'], delegate: delegate as `0x${string}`, about: personRecords.join(', ') }, standingGrant: 'with-self-vault' as const } : {}),
      ...(typeof domain === 'string' ? { org_read_grant: { delegate: delegate as `0x${string}`, server, resources: ['vault:' + domain + '.*'], ops: ['read', 'write', 'delete'] as const } } : {}),
    };
  });
}
