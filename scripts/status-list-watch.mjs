// Exit 1 when any public status list is unreadable, wrongly signed, old or close to expiry.
//   node scripts/status-list-watch.mjs
import { readFileSync } from 'node:fs';
import { checkStatusList } from './lib/status-list-watch.mjs';

const { issuers } = JSON.parse(readFileSync(new URL('./status-lists.json', import.meta.url), 'utf8'));
const checks = issuers.flatMap(({ name, issuer, base, maxAgeMinutes, minHoursLeft }) =>
  ['revocation', 'suspension'].map(async (purpose) => ({
    name, purpose, ...(await checkStatusList({ url: `${base}/${purpose}/0`, issuer, purpose, maxAgeMinutes, minHoursLeft })),
  })));
const results = await Promise.all(checks);
for (const r of results) {
  console.log(`${r.problem ? 'FAIL' : 'ok  '} ${r.name} ${r.purpose}: ${r.problem ?? 'current'}, published ${r.ageMinutes ?? '?'} min ago, ${r.hoursLeft ?? '?'} h left`);
}
process.exitCode = results.length === 0 || results.some((r) => r.problem) ? 1 : 0;
