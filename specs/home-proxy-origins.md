# Home proxy origins

A fresh build must not choose another operator's runtime, vault, edge or wallet issuer.
Set `DEMO_A2A_URL` for the runtime, `DEMO_MCP_URL` for vault binding, `DEMO_EDGE_URL`
for gateway requests and `MYORGWALLET_ISSUER_URL` for wallet issuance before building.
Unset services have no forwarding rule. An unset edge uses a reserved `.invalid`
destination to keep MCP data away from the general A2A proxy. An explicitly empty
`DEMO_EDGE_URL` retains direct local development routing. Set
`NEXT_PUBLIC_DEMO_EDGE_ORIGIN` for browser pairing when an edge is available.
Set `NEXT_PUBLIC_HOME_MCP_ORIGIN` for the connector and its OAuth callback.
The public edge uses a reserved host when unset. An unset connector is disabled.
The host-specific network consent rule remains restricted to its named estate.

## Home MCP registration

An operator enables `home-mcp` by setting `NEXT_PUBLIC_HOME_MCP_ORIGIN` to its
HTTPS origin and `NEXT_PUBLIC_HOME_MCP_DELEGATE` to the public address of the
connector's ask key. Development builds also accept an explicitly configured
loopback origin over HTTP. Reject credentials, path segments, query strings,
fragments and reserved `.invalid` destinations. Register only the exact
`/oauth/callback` URI on the chosen origin. Remove old callback aliases.

To also enable `home-mcp-act`, set `NEXT_PUBLIC_HOME_MCP_ACT_DELEGATE` to
the public address of a separate act key. The act client needs both addresses.
Neither address can be zero, and using the same address disables both clients.
Invalid or absent act settings leave an independently valid ask client available.
The public connector instructions and `/llms.txt` must follow the actual ask
registration. These checks validate configuration shape. Operators must verify
that their connector controls the matching keys before enabling it.

Runtime pairing, demo provisioning and steward approvals prefer `A2A_CUSTODY_URL`
over `DEMO_A2A_URL`. A missing or blank selected runtime returns HTTP 503 before
forwarding pairing data or credentials. Test the configuration and refusal paths
with synthetic requests and no external services.

## Build without a font service

The release archive must build without a network request for typography or an
extra font binary in the bundle. Use Inter when installed on the device and
fall back to the system UI face. Keep the existing brand CSS variable.
