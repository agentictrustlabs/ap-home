// D-P0-2. Only local, disposable DEV_LOCAL fixtures. No deployment configuration.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { isAbsolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const localDocker = '/usr/bin/docker';
const tenant = 'restore-test';
const issuer = 'https://issuer.invalid';
const audience = 'restore-local';
const owner = '0x' + '1'.repeat(40);
const purpose = 'vault-kek:' + owner;

async function freePort() {
  const s = createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const addr = s.address();
  await new Promise<void>(resolve => s.close(() => resolve()));
  if (!addr || typeof addr === 'string') throw new Error('No loopback port');
  return addr.port;
}

export async function withLocalRestore<T>(binary: string, run: (drill: {
  owner: string;
  dir: string;
  service: (role?: 'vault' | 'rotator') => { baseUrl: string; tenantId: string; tokenProvider: () => Promise<string> };
  rotate: (keyId: string) => Promise<void>;
  verifyAudit: () => string;
  restore: () => Promise<number>;
}) => Promise<T>): Promise<T> {
  const uid = process.getuid?.(), gid = process.getgid?.();
  if (!isAbsolute(binary) || process.platform !== 'linux' || !uid || !gid) {
    throw new Error('Use an absolute AKCS development binary path as a non-root Linux user');
  }
  const dir = mkdtempSync('/tmp/ap-local-recovery-');
  const options = { cwd: dir, env: { HOME: dir, PATH: '/usr/bin:/bin', RUST_LOG: 'off' } };
  let pg = '', baseUrl = '';
  let processHandle: ChildProcess | undefined;
  const config = dir + '/local.toml';
  const dockerArgs = ['--config', dir, '--host', 'unix:///var/run/docker.sock'];
  function command(exe: string, args: string[], label: string, input?: Buffer) {
    const r = spawnSync(exe, args, { ...options, input, timeout: 25_000, maxBuffer: 8 << 20 });
    if (r.status !== 0) throw new Error('Local recovery failed at ' + label);
    return r.stdout;
  }
  const docker = (args: string[], input?: Buffer) => command(localDocker, [...dockerArgs, ...args],
    'docker ' + (args[0] === 'exec' ? args[3] : args[0]), input);
  const cli = (...args: string[]) => command(binary, args, args[0] + ' ' + (args[0] === 'operator' ? args[3] : '')).toString().trim();
  const operator = (...args: string[]) => cli('operator', '--config', config, ...args);
  const token = (subject: string) => cli('dev', 'mint-token', '--signing-key', dir + '/issuer-signing-key.pem',
    '--issuer', issuer, '--audience', audience, '--subject', subject);
  const verifyAudit = () => {
    const proof = operator('verify-audit-chain', '--tenant-id', tenant);
    if (!/^OK: [1-9]\d* events verified;/.test(proof)) throw new Error('Missing tenant audit evidence');
    return proof;
  };

  async function database(name: 'original' | 'restored') {
    const socket = dir + '/' + name;
    mkdirSync(socket, { mode: 0o700 });
    writeFileSync(socket + '/init', randomUUID(), { mode: 0o600 });
    // An empty, private directory holds the socket and this disposable cluster's
    // init input only. The container cannot see the root fixture or the dump.
    const id = docker(['run', '--pull=never', '--network=none', '--rm', '-d', '--user', uid + ':' + gid,
      '--tmpfs', `/var/lib/postgresql/data:rw,uid=${uid},gid=${gid},mode=0700,size=192m`,
      '--mount', 'type=bind,source=' + socket + ',target=/var/run/postgresql', '-e', 'POSTGRES_PASSWORD_FILE=/var/run/postgresql/init',
      'postgres:16', '-c', 'listen_addresses=', '-c', 'unix_socket_directories=/var/run/postgresql', '-c', 'unix_socket_permissions=0700',
    ]).toString().trim();
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('Expected an isolated local container');
    pg = id;
    // Wait for the postmaster, not the entrypoint's temporary init server.
    for (let attempt = 0; attempt < 60; attempt++) {
      await sleep(150);
      const ready = spawnSync(localDocker, [...dockerArgs, 'exec', pg, 'sh', '-ec',
        'test "$(cat /proc/1/comm)" = postgres && pg_isready -h /var/run/postgresql -U postgres'],
        { ...options, timeout: 3000 });
      if (ready.status === 0) return socket;
      if (ready.status === 1 && ready.stderr.toString().includes('No such container')) {
        pg = '';
        throw new Error('Isolated PostgreSQL exited during startup');
      }
    }
    throw new Error('Fresh local PostgreSQL failed to start');
  }
  function removeDatabase() {
    if (pg) docker(['rm', '-f', pg]);
    pg = '';
  }
  async function stop() {
    const child = processHandle;
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), 4000);
      try { await exited; } finally { clearTimeout(force); }
    }
    processHandle = undefined;
    baseUrl = '';
  }
  async function configure(socket: string, protector: 'original-root' | 'wrong-root') {
    const address = '127.0.0.1:' + await freePort();
    baseUrl = 'http://' + address;
    writeFileSync(config, `environment = "development"
protection_class = "dev-local"
listen = "${address}"
database_url = "postgres://postgres@${encodeURIComponent(socket)}/postgres"
[root_protector]
provider = "dev-local"
key_file = "${dir}/${protector}"
[auth]
issuer = "${issuer}"
audience = "${audience}"
algorithms = ["EdDSA"]
[auth.jwks]
file = { path = "${dir}/jwks.json" }
`, { mode: 0o600 });
  }
  async function serve(expectSealed = false) {
    processHandle = spawn(binary, ['serve', '--config', config], { ...options, stdio: 'ignore' });
    for (let i = 0; i < 60; i++) {
      await sleep(100);
      if (processHandle.exitCode !== null) throw new Error('Local AKCS exited at startup');
      const res = await fetch(baseUrl + '/readyz', { redirect: 'error', signal: AbortSignal.timeout(1000) }).catch(() => null);
      if (!res) continue;
      const out = await res.json() as { status?: string; sealed?: boolean; database?: string; audit?: string; error?: { code: string } };
      if (expectSealed && res.status === 503 && out.error?.code === 'SEALED') return;
      if (!expectSealed && res.ok && out.status === 'ready' && out.sealed === false && out.database === 'ready' && out.audit === 'ready') return;
      throw new Error('Unexpected local AKCS readiness');
    }
    throw new Error('Local AKCS readiness timed out');
  }
  async function rotate(keyId: string) {
    const body = '{}';
    const res = await fetch(baseUrl + '/v1/keys/' + encodeURIComponent(keyId) + '/rotate', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000), body,
      headers: {
        authorization: 'Bearer ' + token('rotator'), 'content-type': 'application/json',
        'x-akcs-tenant-id': tenant, 'x-akcs-request-id': randomUUID(), 'idempotency-key': randomUUID(),
        'x-akcs-timestamp': new Date().toISOString(), 'x-akcs-body-sha256': createHash('sha256').update(body).digest('base64url'),
      },
    });
    if (!res.ok || (await res.json() as { currentVersion: number }).currentVersion !== 2) {
      throw new Error('Local AKCS rotation failed (' + res.status + ')');
    }
  }
  async function restore() {
    await stop();
    const dump = docker(['exec', '-i', pg, 'pg_dump', '-h', '/var/run/postgresql', '-U', 'postgres', '-Fc', 'postgres']);
    removeDatabase();
    const start = performance.now();
    const socket = await database('restored');
    docker(['exec', '-i', pg, 'pg_restore', '--exit-on-error', '-h', '/var/run/postgresql', '-U', 'postgres', '-d', 'postgres'], dump);
    dump.fill(0);
    await configure(socket, 'wrong-root');
    await serve(true);
    await stop();
    await configure(socket, 'original-root');
    await serve();
    return start;
  }
  try {
    cli('dev', 'gen-root-key', '--out', dir + '/original-root');
    cli('dev', 'gen-root-key', '--out', dir + '/wrong-root');
    cli('dev', 'gen-jwks', '--out-dir', dir, '--kid', 'dev-1');
    await configure(await database('original'), 'original-root');
    cli('migrate', '--config', config);
    operator('init');
    operator('create-tenant', '--tenant-id', tenant, '--name', 'Synthetic', '--envelope-purpose', purpose);
    for (const [role, operations] of [['vault', 'data-key-generate,data-key-unwrap'], ['rotator', 'key-rotate']] as const) {
      operator('bind-caller', '--tenant-id', tenant, '--name', role, '--issuer', issuer, '--subject', role,
        '--operations', operations, '--purposes', purpose, '--protection-levels', 'DEV_LOCAL', '--signing-purposes', 'none');
    }
    await serve();
    const service = (role: 'vault' | 'rotator' = 'vault') => ({ baseUrl, tenantId: tenant, tokenProvider: async () => token(role) });
    return await run({ owner, dir, service, rotate, verifyAudit, restore });
  } finally {
    try { await stop(); } finally {
      try { removeDatabase(); } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  }
}
