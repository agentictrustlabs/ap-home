# Development identities

`personas.json` contains public test account metadata. The display helpers in
`personas.ts` work without a key. The tracked roster cannot sign.

**Treat all keys in older revisions as publicly known.** Earlier test keys
were associated with deployment and registry roles. Check custody, grants,
operator access and recovery roles on every network that used these identities.
Move any real authority to fresh credentials, revoke the original grants and
review activity. Deleting the keys from a checkout does not revoke them.

## Local testing

Use isolated test accounts with fresh development-only keys. Never connect
them to real assets, user data, production services or infrastructure roles.
Keep the signing roster outside source control with owner-only file permissions.
Set `ROSTER` to its absolute path before running scripts that sign as a persona.
`scripts/provision-org-planes.mts` also accepts the existing `PERSONAS` path.
The tracker grant script uses its own format and requires `TRACKER_ACCOUNTS`.
A standard private roster is a JSON object keyed by handle. Each record has a name,
a Smart Agent address in `sa` and its own development `eoaPrivateKey`. Include
`custodies` for an organization only when that account is its actual custodian.

The local provisioning script needs a dedicated `LOCAL_GAS_PAYER_KEY` and a
local chain deployment. It writes `demo/personas.local.json`, ignored by Git.
`scripts/gen-dev-vars.ts` loads this private roster for the local Home.
The Home only enables demo accounts when `ESTATE_STAGE=development` and
`DEMO_PERSONAS_ENABLED=true`. Keep demo flags off on any public service
handling real users. Callers with their own key material can sign independently
of the Home, so these settings cannot contain a previously disclosed key.

### Configure Home for an isolated Anvil chain

Start with a fresh development checkout and the `deployments-anvil.json` from
your own local contracts deployment. This machine-specific file is excluded
from the published contracts package. Run these commands from the Home root.

```sh
export ANVIL_DEPLOYMENTS_PATH=/absolute/path/to/deployments-anvil.json
pnpm exec tsx scripts/gen-dev-vars.ts
```

The generator works offline. Both local scripts require chain ID 31337 and
accept only loopback HTTP(S) origins. The RPC defaults to
`http://127.0.0.1:8545` and the vault to `http://127.0.0.1:8788`.
Override them with `LOCAL_RPC_URL` and `DEMO_MCP_URL`. Keep the stack on
loopback and avoid proxies to public services. The funded Anvil relayer key
is public. The generator stores new development secrets in ignored,
owner-only files and reuses existing values so local identities and
encrypted data survive restarts. Keep these files separate from hosted credentials.

For optional local personas, supply the private roster and isolated funded
payer described above. With Anvil and the local vault running, provision the
accounts, then regenerate the settings before starting Home.

```sh
pnpm --filter @ap-home/home exec tsx scripts/provision-demo-personas-local.ts
pnpm exec tsx scripts/gen-dev-vars.ts
```

Removing `demo/personas.local.json` and regenerating disables demo sign-in
and removes the signer credentials from Home's generated settings. Restart
Home to apply the change. Run `pnpm exec tsx --test scripts/gen-dev-vars.test.mts`
to check the generator with temporary files and no chain connection.
