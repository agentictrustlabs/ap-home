// Spec 470. Offline only. Each run creates a DIFFERENT grant. Review and keep all
// four files together. Neither the plan nor its sentinel signature is approval.
//   pnpm exec tsx scripts/plan-reserved-member.mts --estate <id> --dir /absolute/path/to/new-folder
// Only the issuer account itself can call approveDigest. Preserve all other Worker
// variables (especially the deployed-profile ISSUANCE_STANDING) when applying a plan.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import type { Address } from 'viem';
import type { Delegation } from '@agenticprimitives/delegation';
import { PERSON_HOMES, reservedTerms, type PersonHome } from '../apps/shared/src/person-access.ts';
import { estateCredentialType } from '../apps/agent-runtime/src/estate-credential-types.ts';
import { authorityConfig } from '../apps/agent-runtime/src/evidence/authority.ts';
import { reservedStanding } from '../apps/agent-runtime/src/evidence/estate-badge.ts';
import { estateSignerConfig } from '../apps/agent-runtime/src/evidence/estate-signer.ts';
import { readWorkerSettings } from './lib/estate-rules.mts';
import { buildIssuanceStanding, parseIssuanceStanding, standingPinsOf } from '../apps/agent-runtime/src/evidence/issuance-standing.ts';
import { parseIssuanceRecord } from './estate-oneclick/estate-issuance-steps.mts';
import { validateReservedStanding } from './estate-oneclick/estate-reserved-standing.mts';

const root = realpathSync(resolve(import.meta.dirname, '..'));
const need: (ok: unknown) => asserts ok = (ok) => { if (!ok) throw Error('issuance configuration mismatch'); };

export function publicInputs(home: PersonHome = reservedTerms) {
  const worker = (role: string) => readWorkerSettings(join(root, 'apps/agent-runtime/wrangler.' + home.estate + '-issuance-' + role + '.toml'));
  const reserved = join(root, 'estates/' + home.estate + '.reserved-standing.json');
  return {
    estate: readFileSync(join(root, 'estates/' + home.estate + '.issuance.json'), 'utf8'),
    reserved: existsSync(reserved) ? readFileSync(reserved, 'utf8') : undefined,
    approver: worker('approver'), authority: worker('authority'), signer: worker('signer'),
  };
}

// Parse only the reviewed public variables in the generated, single-line format.
function declarations(toml: string, name: string) {
  const pattern = new RegExp('^\\s*["\']?' + name + '["\']?\\s*=');
  return toml.split(/\r?\n/).filter(line => pattern.test(line));
}
function variable(toml: string, name: string) {
  const declared = declarations(toml, name);
  const text = declared[0]?.match(new RegExp('^' + name + " = '([^']+)'$"))?.[1];
  need(declared.length === 1 && text);
  return text;
}

export function planReservedMember(input: ReturnType<typeof publicInputs>, home: PersonHome = reservedTerms) {
  const record = parseIssuanceRecord(input.estate, home.estate);
  need(record.signing === 'direct' && record.standing && record.approver);
  const key = declarations(input.approver, 'AKCS_APPROVER_KEY_ID');
  need(key.length === 1 && key[0] === 'AKCS_APPROVER_KEY_ID = "' + record.approver.keyId + '"');
  const reservedVar = 'ISSUANCE_RESERVED_STANDING';
  need(!declarations(input.authority, reservedVar).length && !declarations(input.signer, reservedVar).length);
  const prior = parseIssuanceStanding(variable(input.approver, 'ISSUANCE_STANDING'));
  const authority = authorityConfig.parse(JSON.parse(variable(input.authority, 'AUTHORITY_CONFIG')));
  const approver = authorityConfig.parse(JSON.parse(variable(input.approver, 'AUTHORITY_CONFIG')));
  const signerText = variable(input.signer, 'SIGNER_CONFIG');
  const { issue } = estateSignerConfig(signerText);
  const row = estateCredentialType('reserved');
  const pins = row.profile(home.iss).pins;
  need(pins.policyDigest === home.policyDigest && pins.definitionDigest === home.definitionDigest);
  need(same(authority, approver));
  need(same(prior, record.standing.wire) && prior.chainId === home.chainId && prior.ref === record.standing.standingHash &&
    prior.wire.delegator === home.issuer && prior.wire.delegate === record.approver.address &&
    record.standing.approver === record.approver.address && prior.requirement.validUntil === record.standing.validUntil);
  need(issue.subject === home.issuer && issue.estate === home.estate && issue.chainId === home.chainId &&
    authority.chainId === home.chainId && authority.audience === issue.evidence.audience && authority.issuer === issue.evidence.issuer &&
    same(authority.enforcers, issue.enforcers) && prior.delegationManager.toLowerCase() === authority.enforcers.delegationManager);
  for (const [key, value] of Object.entries(authority.enforcers))
    need(value === prior.enforcers[key as keyof typeof prior.enforcers]?.toLowerCase());
  const facets = authority.facets.filter(f => !f.profile && f.credentialType === row.typeId);
  const types = issue.types.filter(t => !t.profile && t.credentialType === row.typeId);
  const member = facets[0], type = types[0];
  need(facets.length === 1 && types.length === 1 && member?.kind === 'estate-membership' && type?.badge &&
    member.keyId === issue.keyId && member.subject === home.issuer && member.actor === issue.actor &&
    member.badge?.homeOrigin === home.iss && member.badge.estate === home.estate &&
    member.akcsKeyId === type.akcsKeyId && same(member.badge, type.badge) &&
    same(member.standing, issue.standing) && member.standing?.standingHash === prior.ref &&
    member.standing.approver === record.approver.address);
  // A renewal must start from one consistent installation. The public wire can
  // be expired. Its presence says nothing about approval or revocation on chain.
  const current = input.reserved === undefined ? undefined : validateReservedStanding(input.reserved, authority);
  if (current) need(same(current, JSON.parse(variable(input.approver, reservedVar))));
  else need(!declarations(input.approver, reservedVar).length);
  const reservedFields = (standing: ReturnType<typeof standingPinsOf>) => ({
    profile: 'reserved', badge: { ...member.badge, policyDigest: pins.policyDigest }, standing,
  });
  const retained = (rows: { profile?: string }[], base: object) => {
    const expected = current ? [{ ...base, ...reservedFields(standingPinsOf(current)) }] : [];
    need(same(rows.filter(r => r.profile !== undefined), expected));
    return rows.filter(r => r.profile === undefined);
  };
  // Strip only the checked sibling from copies of the serialized configs.
  // The signer's parsed view adds a derived baseUrl that must never be persisted.
  const raw = JSON.parse(signerText);
  raw.issue.types = retained(raw.issue.types, type);
  const baseline = (text: string) => {
    const config = JSON.parse(variable(text, 'AUTHORITY_CONFIG'));
    config.facets = retained(config.facets, member);
    return config;
  };
  const authorityBase = baseline(input.authority), approverBase = baseline(input.approver);
  const built = buildIssuanceStanding({
    profile: 'reserved', issuer: home.issuer, approver: record.approver.address as Address, homeOrigin: home.iss,
    chainId: home.chainId, issuerKeyId: issue.keyId, audience: authority.audience,
    delegationManager: prior.delegationManager, enforcers: prior.enforcers,
  });
  const standing = JSON.stringify(built.standing);
  const fresh = parseIssuanceStanding(standing);
  // Check the grant limits alone. No person or credential exists at this stage.
  need(fresh.ref !== prior.ref && fresh.ref !== current?.ref && fresh.ref === built.standingHash && reservedStanding(
    { ...fresh.wire, salt: BigInt(String(fresh.wire.salt)) } as unknown as Delegation, fresh.enforcers,
    { credentialTypeDigest: pins.definitionDigest, policyDigest: pins.policyDigest, ruleId: row.ruleId,
      issuerKeyId: issue.keyId, audience: authority.audience, credentialDigest: fresh.ref },
  ));
  const extra = reservedFields(built.pins);
  raw.issue.types.push({ ...type, ...extra });
  const SIGNER_CONFIG = JSON.stringify(raw);
  estateSignerConfig(SIGNER_CONFIG);
  const extend = (config: ReturnType<typeof baseline>) => {
    config.facets.push({ ...member, ...extra });
    authorityConfig.parse(config);
    return JSON.stringify(config);
  };
  const plan = {
    'authority.vars.json': { AUTHORITY_CONFIG: extend(authorityBase) },
    'approver.vars.json': { AUTHORITY_CONFIG: extend(approverBase), ISSUANCE_RESERVED_STANDING: standing },
    'signer.vars.json': { SIGNER_CONFIG },
    'approval.json': {
      type: 'ap.reserved-estate-membership-plan.v1', estate: home.estate, chainId: home.chainId, issuer: home.issuer,
      ...pins, ruleId: row.ruleId, ...built.pins, validAfter: built.validAfter, validUntil: built.validUntil,
      approve: { ...built.approve, value: '0' }, revoke: { ...built.revoke, value: '0' },
    },
  };
  for (const text of [SIGNER_CONFIG, plan['authority.vars.json'].AUTHORITY_CONFIG, plan['approver.vars.json'].AUTHORITY_CONFIG, standing])
    need(!/"(?:d|token|secret|privateKey|password)"\s*:|Bearer |eyJ[A-Za-z0-9_-]{10,}\.|-----BEGIN /i.test(text));
  return plan;
}

export function writePlan(args: string[]) {
  const [estateFlag, estate, flag, out] = args;
  const home = PERSON_HOMES.find(h => h.estate === estate);
  if (args.length !== 4 || estateFlag !== '--estate' || !home || flag !== '--dir' || !out || !isAbsolute(out))
    throw Error('expected --estate <id> --dir /absolute/new-folder');
  const dir = join(realpathSync(dirname(out)), basename(out));
  const path = relative(root, dir);
  if (!path.startsWith('..' + sep)) throw Error('choose a new folder outside the repository');
  const plan = planReservedMember(publicInputs(home), home);
  mkdirSync(dir, { mode: 0o700 });
  // Call data comes last. A partial write never leaves an approval to execute.
  for (const [name, contents] of Object.entries(plan))
    writeFileSync(join(dir, name), JSON.stringify(contents, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

if (import.meta.main) {
  try {
    writePlan(process.argv.slice(2));
    console.log('Wrote three Worker variable patches and approval.json. No chain checks, approval or deployment performed.');
  } catch {
    console.error("No complete plan. Check the estate's public issuance settings and use --estate <id> --dir /absolute/new-folder outside the repository.");
    process.exitCode = 1;
  }
}
