// Spec 441. The checked Git revision stays the same across both Home builds.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function homeSource(repository: string, dry = false, env = process.env) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9_.-]+$/.test(repository)) throw new Error('Expected a Home GitHub repository.');
  const [org, repo] = repository.split('/');
  if (env.AP_HOME_REF && env.AP_HOME_REF !== 'master') throw new Error('Home deployment requires master.');
  let sha: string;
  if (dry) sha = '1'.repeat(40);
  else if (env.GITHUB_ACTIONS === 'true') {
    if (env.GITHUB_REPOSITORY?.toLowerCase() !== repository.toLowerCase() || env.GITHUB_REF !== 'refs/heads/master') {
      throw new Error('The approved Home must match the master workflow repository.');
    }
    sha = env.GITHUB_SHA ?? '';
  } else {
    const gate = fileURLToPath(new URL('../check-estate-ci.sh', import.meta.url));
    sha = execFileSync('bash', [gate, '--local-source', repository], { encoding: 'utf8' }).trim();
  }
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Home deployment requires the tested commit.');
  return { type: 'github' as const, org, repo, ref: 'master', sha };
}

type Vercel = (path: string, init?: RequestInit) => Promise<{ status: number; json(): Promise<unknown> }>;
type Receipt = {
  id?: string; readyState?: string;
  gitSource?: { sha?: string; ref?: string; type?: string; org?: string; repo?: string };
  meta?: { githubCommitSha?: string };
};

export async function deployHomeRevision(vercel: Vercel, name: string, project: string, gitSource: ReturnType<typeof homeSource>) {
  const start = await vercel('/v13/deployments', {
    method: 'POST', body: JSON.stringify({ name, project, target: 'production', gitSource }),
  });
  if (start.status < 200 || start.status >= 300) throw new Error('Home deployment request failed.');
  const dep = await start.json() as Receipt;
  if (!dep?.id || !/^dpl_[a-zA-Z0-9_-]+$/.test(dep.id)) throw new Error('Missing a valid Home deployment ID.');
  for (let i = 0; i < 120; i++) {
    const response = await vercel('/v13/deployments/' + dep.id);
    if (response.status !== 200) throw new Error('Cannot confirm the Home deployment. Check the provider before retrying.');
    const status = await response.json() as Receipt;
    if (status?.id !== dep.id) throw new Error('Home deployment ID changed.');
    if (status.readyState === 'READY') {
      const src = status.gitSource;
      const hashes = [src?.sha, status.meta?.githubCommitSha].filter(x => x != null);
      if (!hashes.length || hashes.some(hash => hash !== gitSource.sha) ||
          (src?.type != null && src.type !== gitSource.type) ||
          (src?.ref != null && src.ref !== gitSource.ref && src.ref !== 'refs/heads/master') ||
          (src?.org != null && src.org.toLowerCase() !== gitSource.org.toLowerCase()) ||
          (src?.repo != null && src.repo.toLowerCase() !== gitSource.repo.toLowerCase())) {
        throw new Error('The provider did not confirm the tested Home revision. Reconcile the deployment before retrying.');
      }
      return;
    }
    if (status.readyState === 'ERROR' || status.readyState === 'CANCELED') throw new Error('The Home build ' + status.readyState.toLowerCase());
    await new Promise(resolve => setTimeout(resolve, 10_000));
  }
  throw new Error('The Home did not finish building in 20 minutes.');
}
