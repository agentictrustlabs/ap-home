// Offline only. Read from stdin so shell history never contains a grant or a participant list.
import { readFileSync } from 'node:fs';
import { membershipInstallationPlan } from '../src/organization-member-plan.js';

try {
  const installation: unknown = JSON.parse(readFileSync(0, 'utf-8'));
  const plan = membershipInstallationPlan(installation, Math.floor(Date.now() / 1000));
  console.log(JSON.stringify(plan, null, 2));
} catch {
  console.error('Membership plan refused. Check the pilot, grants, schedule, pins and private service assignments.');
  process.exitCode = 1;
}
