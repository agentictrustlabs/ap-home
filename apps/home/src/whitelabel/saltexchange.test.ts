import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it('registers all Salt Exchange callbacks and its workspace service on FaithNet', async () => {
  vi.stubEnv('NEXT_PUBLIC_CONNECT_DOMAIN', 'faithnet.me');
  const { getClient } = await import('../lib/oidc-clients');
  expect(getClient('saltexchange')).toMatchObject({
    name: 'Salt Exchange',
    redirect_uris: [
      'https://saltexchange.faithnet.town/',
      'https://saltexchange.faithnet.estate/',
      'https://saltexchange-web-faithnet.richardpedersen3.workers.dev/',
    ],
    allowed_scopes: ['openid', 'agent'],
    allowed_delegation_templates: ['site-login', 'org-create', 'workspace-create', 'workspace-member-invite', 'workspace-join', 'service-agent-wire', 'workspace-playbook'],
    partnerProgram: { governor: '0x146295f679bc52b92ce26bfdcca23bbca8de68a8', workspace: '0x5e2c7f46e93e5f7fc4fbce977b6fa16fc8be400d', purpose: 'saltexchange:funded-organization' },
    home_api_bearer: ['related-orgs', 'channels', 'app-invite', 'org-badges', 'account-badge', 'linkedin-badge', 'person-badges', 'household-stewards', 'name-search', 'friend-invite'],
    isolated_friend_invites: true,
    delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
    serviceAgentConfig: { a2aBase: 'https://saltexchange-a2a-faithnet.richardpedersen3.workers.dev' },
    workspacePlaybookConfig: { context: 'saltexchange', archetype: 'saltexchange-agent' },
    walletRecordConfig: { returnPath: '/badge-return', badgesOnly: true },
  });
});

it('keeps the FaithNet pilot out of other estates', async () => {
  vi.stubEnv('NEXT_PUBLIC_CONNECT_DOMAIN', 'impact-agent.me');
  const { getClient } = await import('../lib/oidc-clients');
  expect(getClient('saltexchange')).toBeNull();
});

it('only offers an empty personal treasury test funds and cannot create a spend mandate',async()=>{
  vi.stubEnv('NEXT_PUBLIC_CONNECT_DOMAIN','faithnet.me');
  const { getClient } = await import('../lib/oidc-clients');
  const { newMemberPlan, newMemberWork, grantsCoinAtConnect, coinMandateLeg } = await import('../lib/new-member');
  const client = getClient('saltexchange')!;
  const plan = newMemberPlan(client);
  expect(client.verified_treasuries).toBe(true);
  expect(plan).toMatchObject({treasury:true,name:'off',currency:{
    asset:'0xAe86bE64FAeC447e58DE215787e400DaDDD0FC89',decimals:6,initialAmount:200000000000n,
    chainId:34348,spendGrant:false,faucet:true,
  }});
  expect(client.paymentConfig).toBeUndefined();
  expect(grantsCoinAtConnect(client)).toBe(false);
  expect(coinMandateLeg(client,'0x1111111111111111111111111111111111111111')).toBeNull();
  for (const coinBalance of [null,0n,10n]) {
    expect(newMemberWork(plan,{hasTreasury:true,hasProfileName:true,coinBalance})).toMatchObject({seed:coinBalance===0n,treasury:false});
  }
  for (const invalid of [{spend_grant:true},{faucet:false},{faucet_only_chain:1}]) {
    const currency = {...client.new_member!.currency!, ...invalid};
    expect(newMemberPlan({new_member:{personal_treasury:true,currency}}).currency).toBeNull();
  }
});
