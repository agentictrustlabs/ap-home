// Specs 448 §D and 458. Compare keyless records offline. Never load signing inputs.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEMO_PERSONAS, type DemoPersona } from '../demo/personas.js';

function address(value: unknown): string {
  if (typeof value !== 'string' || !/^0x[\da-f]{40}$/i.test(value) || /^0x0{40}$/i.test(value)) {
    throw new Error('invalid address');
  }
  return value.toLowerCase();
}

function addresses(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('invalid address list');
  return value.map(address);
}

function record(value: unknown, fields: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== fields.length || !fields.every((field) => Object.hasOwn(value, field))) {
    throw new Error('invalid fields');
  }
  return value as Record<string, unknown>;
}

function clerk(value: unknown) {
  const { chainId, address: signer } = record(value, ['chainId', 'address']);
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('invalid chain');
  return { chainId, signer: address(signer) };
}

export function checkDemoIsolation(roster: Readonly<Record<string, DemoPersona>>, review?: unknown) {
  const issues = new Set<string>();
  const people = new Set<string>();
  const organizations = new Set<string>();
  const trackerAliases = new Set<string>();
  const publicCustodians = new Set<string>();
  let missingAccounts = 0;
  try {
    for (const person of Object.values(roster)) {
      people.add(address(person.sa));
      if (person.saPerTracker !== undefined) trackerAliases.add(address(person.saPerTracker));
      if (person.eoaAddress !== undefined) publicCustodians.add(address(person.eoaAddress));
      for (const org of person.custodies) organizations.add(address(org.sa));
    }
    if (!people.size) issues.add('missing-public-roster');
    if ([...organizations].some((sa) => people.has(sa) || trackerAliases.has(sa))) issues.add('person-organization-overlap');
    const required = new Set([...people, ...organizations]);
    const excluded = new Set([...required, ...trackerAliases, ...publicCustodians]);
    missingAccounts = required.size;

    if (review === undefined) {
      issues.add('operator-review-required');
    } else {
      const evidence = record(review, [
        'demoCustody', 'otherDemoAddresses', 'operatorClerk', 'observedClerk', 'retiredClerks',
        'productionAuthorities', 'productionDemosDisabled',
      ]);
      if (evidence.productionDemosDisabled !== true) issues.add('production-demos-unconfirmed');
      if (!Array.isArray(evidence.demoCustody)) throw new Error('invalid custody');
      const seen = new Set<string>();
      for (const item of evidence.demoCustody) {
        const row = record(item, ['sa', 'custodians']);
        const sa = address(row.sa);
        const custodians = addresses(row.custodians);
        if (seen.has(sa)) issues.add('duplicate-custody-record');
        seen.add(sa);
        excluded.add(sa);
        if (custodians.length === 0) issues.add('missing-custodians');
        else if (required.delete(sa)) missingAccounts--;
        for (const key of custodians) excluded.add(key);
      }
      if (missingAccounts) issues.add('incomplete-demo-custody');
      for (const key of addresses(evidence.otherDemoAddresses)) excluded.add(key);
      const current = clerk(evidence.operatorClerk);
      const observed = clerk(evidence.observedClerk);
      if (current.chainId !== observed.chainId || current.signer !== observed.signer) issues.add('clerk-record-mismatch');
      const retired = new Set(addresses(evidence.retiredClerks));
      const authorities = new Set(addresses(evidence.productionAuthorities));
      if (!authorities.has(current.signer)) issues.add('clerk-not-in-authority-inventory');
      for (const key of authorities) {
        if (retired.has(key)) issues.add('retired-clerk-in-production');
        if (excluded.has(key)) issues.add('demo-authority-in-production');
      }
    }
  } catch {
    // Never echo values, exception messages, handles or untrusted input field names.
    issues.add('invalid-keyless-inventory');
  }
  return {
    people: people.size, organizations: organizations.size, publicCustodians: publicCustodians.size, missingAccounts,
    issues: [...issues], ok: issues.size === 0,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 1 || args[0] !== '--review')) throw new Error('invalid options');
    const result = checkDemoIsolation(DEMO_PERSONAS, args.length ? JSON.parse(readFileSync(0, 'utf8')) : undefined);
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  } catch {
    console.error('Expected public inventory only or --review with keyless JSON on standard input.');
    process.exitCode = 2;
  }
}
