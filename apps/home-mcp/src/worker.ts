import { WorkerEntrypoint } from 'cloudflare:workers';
import { Store } from './store.js';
export { default, HomeMcpStoreDO } from './index.js';

// Only the Estate runtime binds this entrypoint. Its public HTTP handler has no notification route.
export class ConsentSignals extends WorkerEntrypoint<{ STORE: DurableObjectNamespace; CHAIN_ID: string }> {
  async withdraw(sub: string, client: string, notice: string) {
    if (!new RegExp('^eip155:' + Number(this.env.CHAIN_ID) + ':0x[a-f0-9]{40}$').test(sub) ||
        !/^[A-Za-z0-9._-]{1,128}$/.test(client) || !/^[0-9a-f-]{36}$/.test(notice)) throw new Error('Invalid consent notice');
    const store = new Store(this.env.STORE.get(this.env.STORE.idFromName('home-mcp')));
    return store.withdraw(sub, client, notice);
  }
}
