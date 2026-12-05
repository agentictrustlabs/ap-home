// THE RUNTIME'S DEPLOY PREFLIGHT (scripts/deploy.mts): this runtime reads every owner's Library index through the vault's
// catalog door, so it refuses to deploy against a vault whose /health does not name it.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { CATALOG_DOOR, absentContainerInputs, containerImagesOf, containerRolloutPlan, deploymentArgs, envOf, mcpUrlOf, missingDockerInputs, vaultPreflight } from '../scripts/deploy.mjs';
import { CATALOG_PAGED_FORMAT } from '../src/catalog-pages.js';
import { studioBindingPresent, verifyFaithnetStudio } from '../scripts/studio-deploy-check.mjs';
import { studioPublicOperations } from '../src/studio-operations.js';

describe('the released Faithnet Studio service', () => {
  it('requires the declared named RPC, including its target', () => {
    const binding = {binding:'WANDERWELL_STUDIO', service:'ap-family', entrypoint:'StudioProviderOperations'};
    expect(studioBindingPresent([binding])).toBe(true);
    expect(studioBindingPresent([])).toBe(false);
    expect(studioBindingPresent([{...binding, service:'other-worker'}])).toBe(false);
    expect(studioBindingPresent([{...binding, entrypoint:undefined}])).toBe(false);
  });
  it('checks the typed business reply even when the customer page is unpublished', async () => {
    const owner = '0xafe7989c4d94fbbbdbaf9eca2fe46daa271eb7e9', provider = 'fairy-shimmers.org';
    let receiptOwner = owner;
    const fetcher: typeof fetch = async (_url, init) => {
      if (!init?.body) return Response.json({agentAddress:owner, agentName:provider,
        supportedInterfaces:[{url:'https://edge.faithnet.io/api/a2a/'+provider, protocolBinding:'JSONRPC'}],
        skills:[...studioPublicOperations].map(id => ({id}))});
      const rpc = JSON.parse(String(init.body));
      return Response.json({id:rpc.id, result:{parts:[{data:{owner:receiptOwner, skill:rpc.params.message.parts[0].data.skill,
        error:{code:'provider_unpublished'}}}]}});
    };
    await expect(verifyFaithnetStudio(fetcher)).resolves.toBeUndefined();
    receiptOwner = '0x' + '0'.repeat(40);
    await expect(verifyFaithnetStudio(fetcher)).rejects.toThrow('verified Studio provider receipt');
  });
});

const health = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('the vault preflight', () => {
  it('names the format the runtime speaks', () => expect(CATALOG_DOOR).toBe(CATALOG_PAGED_FORMAT));

  it('passes only a vault whose /health names the catalog door', async () => {
    expect(await vaultPreflight('https://mcp.test', health({ ok: true, catalogDoor: CATALOG_DOOR }))).toBeNull();
    expect(await vaultPreflight('https://mcp.test', health({ ok: true, service: 'demo-mcp' }))).toMatch(/deploy apps\/vault first/);
    expect(await vaultPreflight('https://mcp.test', health({}, 503))).toMatch(/503/);
    expect(await vaultPreflight('https://mcp.test', (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch)).toMatch(/did not answer/);
  });

  it("reads the environment's vault from wrangler.toml", () => {
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    expect(envOf(['--env', 'faithnet'])).toBe('faithnet');
    expect(envOf(['--env=faithnet', '--dry-run'])).toBe('faithnet');
    expect(envOf(['--dry-run'])).toBeNull();
    expect(mcpUrlOf(toml, 'faithnet')).toBe('https://mcp.faithnet.io');
    expect(mcpUrlOf(toml, null)).toMatch(/^http/);
  });
});


it('a bare `wrangler deploy --env` of either estate runs the preflight first (wrangler.toml build.command)', () => {
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  for (const env of ['faithnet', 'impact-agent']) {
    expect(toml).toContain(`[env.${env}.build]\ncommand = "npx tsx scripts/deploy.mts --preflight-only --env ${env}"`);
  }
});

it('does not forward pnpm’s separator to wrangler and drop the requested estate',()=>{expect(deploymentArgs(['--','--env','faithnet'])).toEqual(['--env','faithnet']);});

describe('a container this tree cannot build (the holder-prover keys are gitignored)', () => {
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const appDir = new URL('..', import.meta.url).pathname;
  it("names faithnet's two container images and finds the prover's absent keys from the Dockerfile's own COPY lines", () => {
    expect(containerImagesOf(toml, 'faithnet')).toEqual(['./runtime-container/Dockerfile', '../holder-prover/Dockerfile']);
    expect(containerImagesOf(toml, 'test-two')).toEqual([]);
    const present = absentContainerInputs(toml, 'faithnet', appDir, undefined, () => true);
    expect(present).toEqual([]);
    const absent = absentContainerInputs(toml, 'faithnet', appDir, undefined, (p) => !p.includes('/keys/'));
    expect(absent).toEqual([{ image: '../holder-prover/Dockerfile', missing: ['keys/1k_prepare_proving.key', 'keys/1k_prepare_verifying.key', 'keys/1k_show_proving.key', 'keys/1k_show_verifying.key'] }]);
  });
  it('a glob and a stage copy are judged as Docker would', () => {
    expect(missingDockerInputs('COPY --from=build /out ./\nCOPY *.mjs ./\n', '/ctx', () => false, () => ['server.mjs'])).toEqual([]);
    expect(missingDockerInputs('COPY *.mjs ./\n', '/ctx', () => false, () => [])).toEqual(['*.mjs']);
  });
  it('absent inputs deploy the Worker with no container rollout, loudly; an explicit rollout is refused', () => {
    const absent = [{ image: '../holder-prover/Dockerfile', missing: ['keys/1k_show_proving.key'] }];
    const p = containerRolloutPlan(['--env', 'faithnet'], absent);
    expect(p).toMatchObject({ args: ['--env', 'faithnet', '--containers-rollout', 'none'] });
    expect((p as { warning: string }).warning).toMatch(/CONTAINERS NOT BUILT OR UPDATED.*holder-prover.*keeps the image it runs now/);
    expect(containerRolloutPlan(['--env', 'faithnet', '--containers-rollout', 'immediate'], absent)).toMatchObject({ error: expect.stringMatching(/cannot build/) });
    expect(containerRolloutPlan(['--env', 'faithnet', '--containers-rollout=none'], absent)).toMatchObject({ args: ['--env', 'faithnet', '--containers-rollout=none'] });
    expect(containerRolloutPlan(['--env', 'faithnet'], [])).toEqual({ args: ['--env', 'faithnet'] });
  });
});
