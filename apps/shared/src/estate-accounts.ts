// WHOSE ACCOUNT IS THIS CREDENTIAL'S, WHEN THE ESTATE HAS HAD MORE THAN ONE ACCOUNT FACTORY?
//
// An account's address is a function of the factory that made it. When an estate moves to a new contract generation in
// place (Ring 0 spec 447) every account keeps its address, but the NEW factory computes a different one from the same
// credential: asked alone, it would send every returning person to an empty account. So the estate declares the
// factories it ran before, and an account that EXISTS under one of them is the credential's account. Only a credential
// with none gets the current factory's address.
//
// This is one rule, not a fallback: every declared factory is asked, and a chain that cannot be read throws.
import { AgentAccountClient } from '@agenticprimitives/agent-account';
import { createPublicClient, http, type Address } from 'viem';

type Options = ConstructorParameters<typeof AgentAccountClient>[0];
type Spec = Parameters<AgentAccountClient['getAddressForAgentAccount']>[0];

/** A comma-separated setting of factory addresses; an entry that is not an address is an error, never skipped. */
export function previousFactoriesOf(setting: string | undefined): Address[] {
  return (setting ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(s)) throw new Error(`a previous account factory is not an address: ${s.slice(0, 20)}`);
    return s as Address;
  });
}

export class EstateAccountClient extends AgentAccountClient {
  private readonly prior: AgentAccountClient[];
  private readonly hasCode: (a: Address) => Promise<boolean>;

  constructor(options: Options & { previousFactories?: readonly Address[] }) {
    const { previousFactories = [], ...own } = options;
    super(own);
    this.prior = previousFactories.filter((f) => f.toLowerCase() !== own.factory.toLowerCase()).map((factory) => new AgentAccountClient({ ...own, factory }));
    const reader = this.prior.length ? createPublicClient({ transport: http(own.rpcUrl) }) : null;
    this.hasCode = async (a) => { const c = await reader!.getCode({ address: a }); return !!c && c !== '0x'; };
  }

  override async getAddressForAgentAccount(spec: Spec): Promise<Address> {
    const [current, ...earlier] = await Promise.all([
      super.getAddressForAgentAccount(spec),
      ...this.prior.map(async (p) => { const a = await p.getAddressForAgentAccount(spec); return (await this.hasCode(a)) ? a : null; }),
    ]);
    return earlier.find((a): a is Address => a !== null) ?? (current as Address);
  }
}
