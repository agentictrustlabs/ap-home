// The estate a gate runs against, found by the fixture's runtime (`A2A_URL`): the declaration whose runtime origin is
// that one (a stamped estate's `hosts.runtime`, else the zone's `a2a.` host — the rule deriveVars uses for MCP_URL), with
// its vault origin. No declaration matches ⇒ throw: a gate never guesses which estate it is reading.
import { readDeclarations, type EstateDeclaration } from '../estate-shape.mts';
import { join } from 'node:path';

export const runtimeOf = (d: EstateDeclaration): string => d.hosts?.runtime ?? `https://a2a.${d.zone}`;
export const vaultOf = (d: EstateDeclaration): string => d.hosts?.vault ?? `https://mcp.${d.zone}`;

export function estateForRuntime(root: string, runtime: string): { d: EstateDeclaration; runtime: string; vault: string } {
  const want = runtime.replace(/\/+$/, '');
  const d = readDeclarations(join(root, 'estates')).find((x) => runtimeOf(x) === want);
  if (!d) throw new Error(`no estate declaration has the runtime ${want} (estates/*.estate.json)`);
  return { d, runtime: want, vault: vaultOf(d) };
}
