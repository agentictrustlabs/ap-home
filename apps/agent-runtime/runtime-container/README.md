# Runtime member images

Run these commands in this directory. The standard image is the one selected in
`../wrangler.toml`. It runs the deterministic ACP stub by default. The AP
runtime version matches the estate lock and brings in the ACP package. When
upgrading the estate, refresh this directory's npm lock and check those versions.

```sh
docker build -t ap-home-runtime:local .
```

## Optional Claude Code integration

Home ships a recipe for the stub alone. The optional integration expects
an operator-supplied, separately authorized image with the same startup
contract, the ACP adapter (`claude-code-acp`) and CLI (`claude`) on PATH.
Review the [vendor terms](https://code.claude.com/docs/en/legal-and-compliance),
adapter license, hosted use, authentication and billing before enabling it.
The Home license grants no rights to the vendor tools. Keep the image
private and outside the Home source package. Do not share a personal token.

In an operator-owned deployment, point the runtime container configuration
at your reviewed image pinned by digest. Select `claude-code-acp` only through
`AP_RUNTIME_AGENT_<NAME>` for the intended member. The per-member selection
overrides the deployment default `AP_RUNTIME_AGENT`. Missing commands and
unknown choices fail at startup. Retain the stub as the default. Operators
upgrading a previous Claude-enabled deployment must supply the image and
make the command choice explicitly.

The Worker forwards `AP_RUNTIME_ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`
only to members selecting that command. Use an authorized credential for an
isolated deployment. Never pass credentials as build arguments or store them
in the image. The runtime record and delegate key remain per-member secrets.
