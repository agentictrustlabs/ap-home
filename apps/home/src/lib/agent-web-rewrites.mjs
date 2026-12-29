// Ring 0 spec 469 §4 — the three addresses a person's agent may answer at on its own host, `<label>.<zone>`. Only a build
// that names a zone has them, only on a one-label host of that zone other than `www` (the Home's own), and only these exact paths: "/" and every other page
// of the personal host stay the Home's. What is served, and whether anything is, is the runtime's answer (server/agent-web.ts).
export function agentWebRewrites(zone) {
  if (!zone) return [];
  const has = [{ type: 'host', value: `(?!www[.])[a-z0-9-]+[.]${zone.replaceAll('.', '[.]')}` }];
  return [['/.well-known/did.json', 'did.json'], ['/.well-known/agent-card.json', 'agent-card.json'], ['/api/a2a', 'a2a']]
    .map(([source, document]) => ({ source, has, destination: `/agent-web/${document}` }));
}
