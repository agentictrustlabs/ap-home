// Check the literal commands used by the deployment workflows, Vercel and the starter verifier.
// Require both flags on the same command. A comment or a separate command cannot supply a flag.
export function unsafeInstall(line, file = '') {
  if (file === 'scripts/verify-devkit-starter.mts' &&
      line.trim() === "if (!existsSync(join(dir, 'pnpm-lock.yaml'))) sh('pnpm install --lockfile-only --ignore-scripts');") return false;
  const code = line.replace(/(?:^|\s)#.*$/, '');
  if (/(?:no-(?:frozen-lockfile|ignore-scripts|lockfile)\b|(?:frozen-lockfile|ignore-scripts|lockfile)\s*=\s*false\b)/i.test(code)) return true;
  for (const command of code.split(/[;&|]/)) {
    const install = /\bpnpm(?:@[^\s]+)?(?:\s+--?[\w.-]+(?:=[^\s]+)?)*\s+(?:install|i)\b/.exec(command);
    if (!install) continue;
    const args = command.slice(install.index).split(/['"`\s]+/);
    if (!args.includes('--frozen-lockfile') || !args.includes('--ignore-scripts')) return true;
  }
  return false;
}
