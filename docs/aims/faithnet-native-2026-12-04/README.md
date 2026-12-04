# Faithnet Town and Estate evidence · 2026-12-04

The Estate demonstrates M1, M5, M11, M14, M15 and M16. Eight conditions still block a conformance claim. The Faithnet federation receiving door now supplies signed evidence for the strict HTTP message-signature profile on chain 34348. Its ten checks include seven expected refusals. M6 additionally requires durable operation replay evidence. The Town signed-card gate passed on its own deployment subject. [Estate statement](statement.json) · [Signed Estate reports](estate.json) · [Signed Town report](town.json)

Native vault MCP accepts Agentic Primitives delegation and signed invocation proofs at `/mcp/v2`. Clients using the optional OAuth connector discover Home MCP through its protected-resource metadata and use the S256 code flow. The Estate's OAuth discovery gate checks the challenge, resource, issuer, endpoints and scopes. The receiving door's signature check requires no OAuth token. Neither discovery nor transport verification grants permission to perform a tool operation.

The signed reports and their exact output bytes were uploaded and read back from the private `faithnet-runtime-audit-archive` bucket at `aims-evidence/sha256/ca290a759f9d09f97d51805291e849066e2874f32aef3f7a262681ae58848a9f.json`. The gate source was clean at ap-home `0d961578`, ap-town `26a7415` and ap-federation `43b6217`. For another run, use a new directory under this repository and clean checkouts at the pinned Town and federation revisions.

```sh
pnpm exec tsx scripts/run-faithnet-aims.mts docs/aims/faithnet-next /path/to/ap-town /path/to/ap-federation
pnpm exec tsx scripts/archive-faithnet-aims.mts docs/aims/faithnet-next
```
