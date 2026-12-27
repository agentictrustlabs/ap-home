// Refuses and records every outbound connection of this process except one loopback RPC endpoint, and every DNS question.
// It patches the socket layer, below fetch, http, https and undici, so a new HTTP client cannot slip past it.
// Child processes (anvil, forge) are outside it: no credential code runs in them.
import dgram from 'node:dgram';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';

export interface NetworkGuard { allowed: number; refused: string[]; restore(): void }

export function guardNetwork(rpcUrl: string): NetworkGuard {
  const { hostname, port } = new URL(rpcUrl);
  const guard: NetworkGuard = { allowed: 0, refused: [], restore: () => {} };
  const undo: (() => void)[] = [];
  const patch = (target: object, name: string, make: (original: (...a: unknown[]) => unknown) => (...a: unknown[]) => unknown) => {
    const t = target as Record<string, (...a: unknown[]) => unknown>, original = t[name]!;
    t[name] = make(original);
    undo.push(() => { t[name] = original; });
  };
  const refuse = (what: string): never => { guard.refused.push(what); throw new Error(`network guard: ${what}`); };

  patch(net.Socket.prototype, 'connect', (original) => function (this: unknown, ...args: unknown[]) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const to = typeof first === 'object' && first !== null ? (first as { host?: string; port?: unknown; path?: string })
      : { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
    if (to.host === hostname && String(to.port) === port) { guard.allowed++; return original.apply(this, args); }
    return refuse(`connect ${to.host ?? 'localhost'}:${String(to.port ?? ('path' in to ? to.path : ''))}`);
  });
  for (const [where, module] of [['dns', dns], ['dns/promises', dns.promises]] as const)
    for (const name of Object.keys(module).filter((k) => /^(lookup|resolve|reverse)/.test(k)))
      patch(module, name, () => (host) => refuse(`${where}.${name} ${String(host)}`));
  patch(dgram.Socket.prototype, 'send', () => () => refuse('udp send'));
  syncBuiltinESMExports();
  guard.restore = () => { for (const u of undo.reverse()) u(); syncBuiltinESMExports(); };
  return guard;
}
