import { expect, it } from 'vitest';
import { APP_WORK_OPS } from '../src/app-work.js';
import readers from '../src/workspace-playbook-readers.json';
import { workspacePermissions } from '../src/workspace-registration.js';

const role = 'org.membership.role', playbook = 'channels.workspacePlaybook.read';
// AP3-shaped fixture. These principals and this client exist only in tests.
const env = { BROKER_ISS: 'https://ap3.example.test', CHAIN_ID: '3436996' };
const client = 'pilot-reader', governor = '0x' + 'a'.repeat(40), workspace = '0x' + 'b'.repeat(40);
const row = { issuer: env.BROKER_ISS, chain: env.CHAIN_ID, clientId: client, governor, workspace };
const operations = [role, playbook, ...APP_WORK_OPS];

it.each(operations)('requires an explicit scope for %s on its exact estate, client and principal', selected => {
  const allows = workspacePermissions([{ ...row, scopes: [selected] }]);
  const target = selected === playbook ? workspace : governor;
  for (const op of operations) {
    expect(allows(env, client, op === playbook ? workspace : governor, op)).toBe(op === selected);
  }
  expect(allows(env, client, target === governor ? workspace : governor, selected)).toBe(false);
  expect(allows(env, 'another-client', target, selected)).toBe(false);
  expect(allows(env, null, target, selected)).toBe(false);
  expect(allows({ ...env, BROKER_ISS: 'https://www.faithnet.me' }, client, target, selected)).toBe(false);
  expect(allows({ ...env, CHAIN_ID: '34348' }, client, target, selected)).toBe(false);
  expect(allows(env, client, target, selected + '.other')).toBe(false);
});

it('denies missing, malformed, unknown or ambiguous permissions without a legacy default', () => {
  const approved = { ...row, scopes: [role] };
  for (const input of [null, [], [row], [approved, approved], [{ ...approved, workspace: governor }],
    ...[[], [role, role], [role, 'work.*'], ['*'], [role, 'work.unknown'], role, [role, 1]].map(scopes => [{ ...row, scopes }])]) {
    expect(workspacePermissions(input)(env, client, governor, role)).toBe(false);
  }
});

it('preserves the existing FaithNet registration and every previously enabled operation', () => {
  const faithnet = { BROKER_ISS: 'https://www.faithnet.me', CHAIN_ID: '34348' };
  const org = '0x146295f679bc52b92ce26bfdcca23bbca8de68a8', agent = '0x5e2c7f46e93e5f7fc4fbce977b6fa16fc8be400d';
  const allows = workspacePermissions(readers);
  for (const op of operations) {
    const target = op === playbook ? agent : org;
    expect(allows(faithnet, 'saltexchange', target, op), op).toBe(true);
    expect(allows(env, 'saltexchange', target, op), op).toBe(false);
  }
});
