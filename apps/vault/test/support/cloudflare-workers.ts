// `cloudflare:workers` exists only inside a Worker. Under vitest the two base classes are these: they keep `ctx` and
// `env` exactly as the runtime's do, so an entrypoint or a Durable Object class can be constructed over fakes.
export class WorkerEntrypoint<E = unknown> {
  constructor(public ctx: { waitUntil(promise: Promise<unknown>): void }, public env: E) {}
}
export class DurableObject<E = unknown> {
  constructor(public ctx: { storage: unknown }, public env: E) {}
}
