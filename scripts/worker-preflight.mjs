// Validate before network access, even with a stale-tree or vault-readiness override.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

export function checkWorkerDeployment(app, target, args) {
  // Deployment must consume the inspected file. Operator overrides belong in the declaration.
  const selections = args.filter((arg) => /^(?:--env(?:=|$)|-e)/.test(arg));
  if (selections.length !== 1 || !target || !/^[a-zA-Z0-9_-]+$/.test(target) ||
      args.some((arg) => /^(?:-c|--(?:config|cwd|var|env-file|secrets-file|keep-vars|define)(?:=|$))/.test(arg))) {
    throw new Error('Deploy a named estate using its reviewed configuration. Inline overrides are disabled.');
  }
  const file = fileURLToPath(new URL('./check_deploy_safety.py', import.meta.url));
  const checked = spawnSync('python3', ['-I', '-B', file, '--app', app, '--target', target], { stdio: 'inherit' });
  if (checked.status !== 0) throw new Error('Deployment checks failed. Require Python 3.11+ and a safe Worker configuration.');
  const declaration = new URL('../estates/' + target + '.estate.json', import.meta.url);
  if (JSON.parse(readFileSync(declaration, 'utf8')).stage !== 'development') {
    const ci = fileURLToPath(new URL('./check-estate-ci.sh', import.meta.url));
    if (spawnSync('bash', [ci, '--production'], { stdio: 'inherit' }).status !== 0) {
      throw new Error('Production requires a clean master checkout and successful CI.');
    }
  }
}
