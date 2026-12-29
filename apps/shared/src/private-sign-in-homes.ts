// A sign-in origin never confers person-service or credential-issuer authority.
// The Home, its private account service and its vault must agree on these tuples.
export const privateSignInHomes = Object.freeze({
  ap1: Object.freeze({ estate: 'ap1-estate', iss: 'https://ap1.agenticprimitives.net', chainId: 3432073 } as const),
  ap3: Object.freeze({ estate: 'ap3-estate', iss: 'https://ap3.agenticprimitives.net', chainId: 3436996 } as const),
  faithnet: Object.freeze({ estate: 'faithnet', iss: 'https://www.faithnet.me', chainId: 34348 } as const),
});
const homes = Object.values(privateSignInHomes);

export const privateSignInHomeForChain = (chainId: number) =>
  homes.find(home => home.chainId === chainId) ?? null;

export const privateSignInHomeOf = (env: { ESTATE_ID?: string; CHAIN_ID?: string }) =>
  homes.find(home => home.estate === env.ESTATE_ID && String(home.chainId) === env.CHAIN_ID) ?? null;
