// Ring 0 spec 469 §4 — the three addresses a person's agent may answer at on its own host, `<label>.<zone>`. Only a build
// that names a zone has them, only on a one-label host of that zone other than `www` (the Home's own), and only these exact paths: "/" and every other page
// of the personal host stay the Home's. What is served, and whether anything is, is the runtime's answer (server/agent-web.ts).
export function agentWebRewrites(zone) {
  if (!zone) return [];
  const has = [{ type: 'host', value: `(?!www[.])[a-z0-9-]+[.]${zone.replaceAll('.', '[.]')}` }];
  return [['/.well-known/did.json', 'did.json'], ['/.well-known/agent-card.json', 'agent-card.json'], ['/api/a2a', 'a2a']]
    .map(([source, document]) => ({ source, has, destination: `/agent-web/${document}` }));
}

// A PERSON'S PUBLIC PAGE at the front door of their own host, `https://<label>.<domain>/`. Only a build that names the
// ONE registered app whose people have pages (`NEXT_PUBLIC_PERSON_PAGES_CLIENT`) has it, only on a one-label host of
// the Home's own domain other than `www`, and only "/" itself. The Home's ceremonies that run at a person's host
// arrive at "/" with a query (`?start`, `?signin`, an app's sign-in request): those stay the Home's, as does every
// other path. This rule must run BEFORE the Home's own page at "/" (next.config.mjs `beforeFiles`); the three identity
// paths above are untouched by it.
// The domain is written into the condition as it is, dots unescaped, so a Home filled in from a template
// (scripts/estate-oneclick/home-template.mts) carries its own host here too. A dot therefore admits any one character;
// the handler is the exact check (server/person-page.ts `personPageLabel`), and answers not-found for any other host.
export const PERSON_PAGE_HOME_QUERIES = ['start', 'signin', 'client_id', 'delegate', 'agent_name', 'connect_status', 'signer', 'code', 'state'];
export function personPageRewrites(domain, client) {
  if (!domain || !client || !/^[a-z0-9.-]+$/.test(domain)) return [];
  return [{ source: '/', has: [{ type: 'host', value: `(?!www[.])[a-z0-9-]+[.]${domain}` }],
    missing: PERSON_PAGE_HOME_QUERIES.map((key) => ({ type: 'query', key })), destination: '/person-page' }];
}
