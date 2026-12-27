// THE CREDENTIAL LIFETIME TABLE (AIMS M4; spec 450 §8.1 `CredentialLifetimePolicyV1`, product half).
//
// Every class of credential or grant this product mints or holds, with the longest lifetime it may carry here, the
// profile's maximum (spec 450 §8.1), and how it is renewed. The gate (`apps/home/src/lib/credential-lifetimes.test.ts`,
// `apps/agent-runtime/test/credential-lifetimes.test.ts`) builds each class with its REAL builder, reads the bound off
// the minted credential (the timestamp caveat's `validUntil`), and fails on a builder that is in no class, or a minted
// bound over the class's `maxSeconds`.
//
// `maxSeconds` is what the product mints TODAY (a class over the profile carries `overProfile` and the owner decision
// it waits on). `profileMaxSeconds` is spec 450's number. All values are testing values (decision register A7).
// A class is shortened only where renewal already exists (`renewal` names it); the rest are owner decisions.

const H = 3600;
const D = 24 * H;
export const MCP_BEARER_CONSENT_SECONDS = 90 * D;

export type LifetimeSeconds = number | 'single-use';

export interface CredentialLifetimeClassV1 {
  id: string;
  /** Where it is minted (file · symbol). */
  mintedAt: string;
  /** What presents or holds it. */
  usedBy: string;
  /** The longest lifetime this product mints for the class now. */
  maxSeconds: LifetimeSeconds;
  /** Spec 450 §8.1's maximum, or null where the profile names none. */
  profileMaxSeconds: LifetimeSeconds | null;
  /** How the holder gets a fresh one, or null when nothing renews it (expiry ends it). */
  renewal: string | null;
  /** Over the profile's maximum: why, and the decision it waits on. */
  overProfile?: string;
  /** Exported builders in `apps/home/src/lib/delegation.ts` that mint this class (the gate's completeness check). */
  homeBuilders?: readonly string[];
}

export const CREDENTIAL_LIFETIMES: readonly CredentialLifetimeClassV1[] = [
  { id: 'mandate', mintedAt: 'harness / Home (per ask)', usedBy: 'the runtime verifier, one plan', maxSeconds: 'single-use', profileMaxSeconds: 'single-use', renewal: null },
  { id: 'person-session-leaf', mintedAt: 'home lib/delegation.ts issueSessionDelegation / buildApprovedSessionDelegation (PERSON_INTERACTIONS_SESSION_LEAF_TTL_SECONDS)', usedBy: 'InteractionsDO session key, relying-app session key (DEL-001)', maxSeconds: 12 * H, profileMaxSeconds: 24 * H, renewal: 'Home load re-issues an expired leaf (activateInteractionsIfNeeded, leafLive=false); relying app re-signs at connect', homeBuilders: ['issueSessionDelegation', 'buildApprovedSessionDelegation'] },
  { id: 'org-session-leaf-ladder', mintedAt: 'home home/onboarding.ts activateInteractionsIfNeeded (ORG_INTERACTIONS_SESSION_LEAF_TTL_SECONDS × LADDER_RUNGS)', usedBy: 'an org / service / workspace InteractionsDO', maxSeconds: 3 * 365 * D, profileMaxSeconds: 24 * H, renewal: 'only the steward re-enabling', overProfile: '365 d per rung × 3 rungs: the steward signs once and does not return; shortening needs a steward-side renewal (owner decision)' },
  { id: 'ask-as-me-wire', mintedAt: 'home lib/delegation.ts issueAskAsMeDelegation', usedBy: 'Home MCP / publishing gateway key (spec 397)', maxSeconds: 30 * D, profileMaxSeconds: 30 * D, renewal: 'the person re-connects the client', homeBuilders: ['issueAskAsMeDelegation'] },
  { id: 'standing-wire', mintedAt: '@agenticprimitives/delegation buildStandingWire (act-as-me, 397 §11)', usedBy: 'Home MCP act key', maxSeconds: 30 * D, profileMaxSeconds: 30 * D, renewal: 'the person renews' },
  { id: 'person-site-grant', mintedAt: 'home home/onboarding.ts givePermission → buildApprovedSiteDelegation(…, PERSON_SITE_GRANT_VALIDITY_SECONDS)', usedBy: 'a relying app for its session', maxSeconds: 90 * D, profileMaxSeconds: 90 * D, renewal: 'every connect mints one; the browser reuses it only while ≥ 30 d remain (lib/grant-cache.ts)' },
  { id: 'self-vault-grant', mintedAt: 'home lib/delegation.ts buildApprovedSelfVaultGrant / issueSelfVaultGrant (SELF_VAULT_GRANT_VALIDITY_SECONDS)', usedBy: 'a relying app (self_vault_grant) · the person\'s Agent Card Studio', maxSeconds: 90 * D, profileMaxSeconds: 90 * D, renewal: 'every connect mints one (reused only while ≥ 30 d remain); the Studio re-mints when /connect/self-grant answers null for an expired one', homeBuilders: ['buildApprovedSelfVaultGrant', 'issueSelfVaultGrant'] },
  { id: 'site-grant-structural', mintedAt: 'home lib/delegation.ts issueSiteDelegation / buildApprovedSiteDelegation default (org → relying app, org → person stewardship, org → broker; member enroll)', usedBy: 'stewardship recogniser, relying apps, broker', maxSeconds: 365 * D, profileMaxSeconds: 90 * D, renewal: null, overProfile: 'stewardship and org-connect grants are minted once; no re-issue at expiry exists (owner decision)', homeBuilders: ['issueSiteDelegation', 'buildApprovedSiteDelegation'] },
  { id: 'vault-record-scope-grant', mintedAt: 'home lib/delegation.ts issueVaultRecordScopeDelegation', usedBy: 'vault-subject role ceremonies', maxSeconds: 365 * D, profileMaxSeconds: 90 * D, renewal: null, overProfile: 'no renewal path (owner decision)', homeBuilders: ['issueVaultRecordScopeDelegation'] },
  { id: 'vault-key-authorization', mintedAt: 'home lib/delegation.ts buildVaultKeyAuthorization', usedBy: 'the vault\'s key binding (vault-key.ts, ≤ 400 d accepted)', maxSeconds: 90 * D, profileMaxSeconds: 90 * D, renewal: 'the person re-binds (bind-vault-key)', homeBuilders: ['buildVaultKeyAuthorization'] },
  { id: 'inbox-delivery-grant', mintedAt: 'home lib/delegation.ts issueInboxDeliveryDelegation / buildApprovedInboxDeliveryDelegation', usedBy: 'the delivery service agent (write-only inbox)', maxSeconds: 365 * D, profileMaxSeconds: 90 * D, renewal: null, overProfile: 'status reports presence only (deliveryGranted), never expiry, so nothing re-issues an expired one (owner decision; needs a DO status field)', homeBuilders: ['issueInboxDeliveryDelegation', 'buildApprovedInboxDeliveryDelegation'] },
  { id: 'interactions-grant', mintedAt: 'home lib/delegation.ts issueInteractionsDelegation / buildApprovedInteractionsDelegation', usedBy: 'InteractionsDO (plane B)', maxSeconds: 365 * D, profileMaxSeconds: 90 * D, renewal: null, overProfile: 'the Home re-issues on a missing scope or an expired leaf, never on the grant\'s own expiry (`current` does not read it); an org\'s steward may not return (owner decision)', homeBuilders: ['issueInteractionsDelegation', 'buildApprovedInteractionsDelegation', 'buildInteractionsGrantForScript'] },
  { id: 'org-resource-access-grant', mintedAt: 'home lib/delegation.ts issueOrganizationResourceAccessDelegation / issueOrganizationLibraryMemberAccessDelegation / issueWorkspaceMembershipAccessDelegation / issueLibraryAccessDelegation / issueMemberProfileAccessDelegation', usedBy: 'members, workspaces, library readers', maxSeconds: 365 * D, profileMaxSeconds: 90 * D, renewal: null, overProfile: 'minted once at enroll / share; no re-issue (owner decision)', homeBuilders: ['issueOrganizationResourceAccessDelegation', 'issueOrganizationLibraryMemberAccessDelegation', 'issueWorkspaceMembershipAccessDelegation', 'issueLibraryAccessDelegation', 'issueMemberProfileAccessDelegation'] },
  { id: 'consult-grant', mintedAt: 'home lib/delegation.ts issueConsultabilityDelegation / issueOrgConsultRoutingDelegation / issueServiceLibraryReadWire (CONSULT_GRANT_VALIDITY_SECONDS)', usedBy: 'org consult routing, service library read', maxSeconds: 180 * D, profileMaxSeconds: 90 * D, renewal: null, overProfile: 'no renewal path (owner decision)', homeBuilders: ['issueConsultabilityDelegation', 'issueOrgConsultRoutingDelegation', 'issueServiceLibraryReadWire'] },
  { id: 'archetype-dispatch-grant', mintedAt: 'home lib/delegation.ts issueArchetypeDispatchDelegation', usedBy: 'archetype relay', maxSeconds: 90 * D, profileMaxSeconds: 90 * D, renewal: 'the steward re-grants', homeBuilders: ['issueArchetypeDispatchDelegation'] },
  { id: 'service-agent-wire', mintedAt: 'home lib/delegation.ts issueServiceAgentWireDelegation / issueServicePeerSessionDelegation / issueAgentSigningWire', usedBy: 'service agents\' delegate keys', maxSeconds: 90 * D, profileMaxSeconds: 90 * D, renewal: 'the steward re-signs', homeBuilders: ['issueServiceAgentWireDelegation', 'issueServicePeerSessionDelegation', 'issueAgentSigningWire'] },
  { id: 'operational-intent-grant', mintedAt: 'home lib/delegation.ts issueOperationalIntentDelegation / buildApprovedOperationalIntentDelegation', usedBy: 'org → agent operational intents', maxSeconds: 90 * D, profileMaxSeconds: 90 * D, renewal: 'the steward re-grants', homeBuilders: ['issueOperationalIntentDelegation', 'buildApprovedOperationalIntentDelegation'] },
  { id: 'org-read-grant', mintedAt: 'home lib/delegation.ts buildApprovedOrgReadDelegation / issueOrgReadDelegation (ORG_READ_GRANT_VALIDITY_SECONDS)', usedBy: 'an app workspace agent reading an org\'s record in place; a governor reading a workspace', maxSeconds: 365 * D, profileMaxSeconds: 90 * D, renewal: null, overProfile: 'minted once at org-connect / workspace creation; no re-issue exists — spec 450 §8.1\'s "silent re-issue (8f4b1e4a)" is the interactions-grant scope re-issue, not this (owner decision)', homeBuilders: ['buildApprovedOrgReadDelegation', 'issueOrgReadDelegation'] },
  { id: 'workspace-operating-grant', mintedAt: 'home lib/delegation.ts buildApprovedWorkspaceOperatingDelegation / issueWorkspaceOperatingDelegation', usedBy: 'the governed workspace agent', maxSeconds: 365 * D, profileMaxSeconds: 90 * D, renewal: null, overProfile: 'minted once at workspace creation; no re-issue (owner decision)', homeBuilders: ['buildApprovedWorkspaceOperatingDelegation', 'issueWorkspaceOperatingDelegation'] },
  { id: 'payment-mandate', mintedAt: 'home lib/delegation.ts issuePaymentDelegation (x402 push / subscription pull)', usedBy: 'a relying app or payee', maxSeconds: 365 * D, profileMaxSeconds: null, renewal: 're-connect with a payment config (bounded by per-charge, aggregate and window caps; spec 450 §8.1 names no row — a subscription needs its periods)', homeBuilders: ['issuePaymentDelegation'] },
  { id: 'scoped-host-grant', mintedAt: 'home lib/delegation.ts issueScopedDelegation (caller-supplied caveats; connect-treasury: 1 y, ConnectTreasuryModal YEAR)', usedBy: 'a treasury host', maxSeconds: 365 * D, profileMaxSeconds: 90 * D, renewal: null, overProfile: 'the caller supplies the bound (owner decision)', homeBuilders: ['issueScopedDelegation'] },
  { id: 'content-signer-leaf', mintedAt: 'home home/onboarding.ts authorizeContentSigningForOwner (one year)', usedBy: 'content signing identities\' KMS keys', maxSeconds: 365 * D, profileMaxSeconds: 90 * D, renewal: 'the custodian re-runs the ceremony', overProfile: 'manual ceremony (owner decision)' },
  { id: 'friendship-grant', mintedAt: 'agent-runtime friend-offers.ts friendGrantFor · friend-invitations.ts FRIENDSHIP_SECONDS', usedBy: 'the friend\'s agent', maxSeconds: 365 * D, profileMaxSeconds: 90 * D, renewal: null, overProfile: 'no renewal is built ("before it is renewed" names none) (owner decision)' },
  { id: 'invite-grant', mintedAt: 'agent-runtime harness-run.ts inviteGrantForRequirement', usedBy: 'the invitee', maxSeconds: 365 * D, profileMaxSeconds: 30 * D, renewal: null, overProfile: 'profile wants single use + 30 d to accept (owner decision)' },
  { id: 'chartered-stewardship-grant', mintedAt: 'agent-runtime harness-run.ts (team/org create via the Ask: validAfter + 365 d)', usedBy: 'the steward of a chartered agent', maxSeconds: 365 * D, profileMaxSeconds: 90 * D, renewal: null, overProfile: 'minted once at charter (owner decision)' },
  { id: 'study-grant', mintedAt: 'home lib/coaches.ts STUDY_GRANT_DAYS', usedBy: 'a coach', maxSeconds: 365 * D, profileMaxSeconds: 90 * D, renewal: null, overProfile: 'no renewal path (owner decision)' },
  { id: 'directory-listing', mintedAt: 'home home/directory.ts (validityDays ?? 180)', usedBy: 'directory readers', maxSeconds: 180 * D, profileMaxSeconds: null, renewal: 're-publish' },
  { id: 'read-grant', mintedAt: 'home lib/read-grant-build.ts READ_GRANT_VALIDITY_SECONDS', usedBy: 'an app reading a person\'s record', maxSeconds: 30 * D, profileMaxSeconds: 90 * D, renewal: 'the person re-grants' },
  { id: 'community-messaging-grant', mintedAt: 'home lib/messaging-ceremony.ts COMMUNITY_MESSAGING_VALIDITY_SECONDS', usedBy: 'org members messaging', maxSeconds: 90 * D, profileMaxSeconds: 90 * D, renewal: 're-approve' },
  { id: 'runtime-pairing-session-wire', mintedAt: 'agent-runtime runtime-pairing.ts (default 30 d, accepted ≤ 365 d)', usedBy: 'a self-hosted runtime member', maxSeconds: 365 * D, profileMaxSeconds: 24 * H, renewal: 'pair again', overProfile: 'the pairing option accepts up to 365 d (owner decision)' },
  { id: 'demo-steward-grant', mintedAt: 'agent-runtime demo-steward grant script (1–90 d, used 30 d)', usedBy: 'the dev-only demo steward (A4)', maxSeconds: 90 * D, profileMaxSeconds: 90 * D, renewal: 're-run scripts/demo-steward-grant.mts' },
  { id: 'home-session', mintedAt: 'home server/_lib/session-ttl.ts HOME_SIGN_IN_TTL · recognition.ts', usedBy: 'the Home', maxSeconds: 7 * D, profileMaxSeconds: 12 * H, renewal: 'sign in', overProfile: 'FaithNet owner decision 2026-12-07: seven days from an ordinary human sign-in' },
  { id: 'relying-app-id-token', mintedAt: 'home server/_lib/session-ttl.ts (default 7 d, ceiling 30 d)', usedBy: 'relying apps (bearer)', maxSeconds: 30 * D, profileMaxSeconds: 24 * H, renewal: 'sign in', overProfile: 'default 7 d, per-client up to 30 d (the Seed Bible reader) — owner decision' },
  { id: 'runtime-a2a-session', mintedAt: '@agenticprimitives/connect-auth SESSION_TTL_SECONDS', usedBy: 'the runtime\'s cookie session', maxSeconds: 24 * H, profileMaxSeconds: 24 * H, renewal: 'sign in' },
  { id: 'home-mcp-access', mintedAt: 'home-mcp (mcp-oauth AS_DEFAULTS.accessTtlSeconds)', usedBy: 'MCP clients (Claude.ai)', maxSeconds: H, profileMaxSeconds: H, renewal: 'refresh token' },
  { id: 'home-mcp-refresh', mintedAt: 'home-mcp (mcp-oauth AS_DEFAULTS.refreshTtlSeconds)', usedBy: 'MCP clients', maxSeconds: 30 * D, profileMaxSeconds: 30 * D, renewal: 'rotating refresh' },
  { id: 'home-mcp-connection-key', mintedAt: 'home-mcp operator.ts KEY_ACCESS_TTL_SECONDS', usedBy: 'an operator-registered connection key client', maxSeconds: 30 * D, profileMaxSeconds: H, renewal: 'run /connect/key again', overProfile: 'a pasted key has no refresh path (owner decision)' },
  { id: 'mcp-connector-bearer', mintedAt: 'runtime bounds the holder-provided token at attach, enforced on each outgoing MCP call', usedBy: 'the runtime calling the holder’s attached MCP server', maxSeconds: MCP_BEARER_CONSENT_SECONDS, profileMaxSeconds: MCP_BEARER_CONSENT_SECONDS, renewal: 'the holder reattaches the connector with a current token' },
];

export const credentialLifetime = (id: string): CredentialLifetimeClassV1 | undefined => CREDENTIAL_LIFETIMES.find((c) => c.id === id);

/** Builders in `apps/home/src/lib/delegation.ts` that mint no credential of their own lifetime (they return caveats,
 *  selectors or scopes). The gate's completeness check accepts these by name and nothing else. */
export const NOT_A_LIFETIME_BUILDER: ReadonlySet<string> = new Set(['siteCaveats', 'askAsMeCaveats', 'libraryVaultScope', 'consultSkillSelector', 'a2aSkillSelector', 'archetypeMethod', 'archetypeMethodSelectors', 'operationalIntentSelectors', 'selfVaultCaveats', 'wireExpiresAtMs']);

/** Judge one minted bound against the table. `seconds` is validUntil − mint time. */
export function judgeLifetime(id: string, seconds: number): { ok: true } | { ok: false; why: string } {
  const c = credentialLifetime(id);
  if (!c) return { ok: false, why: `no lifetime class "${id}" in the table` };
  if (c.maxSeconds === 'single-use') return { ok: false, why: `${id} is single-use; a timed bound of ${seconds}s is not` };
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return { ok: false, why: `${id} has no positive finite lifetime in whole seconds` };
  return seconds <= c.maxSeconds + 120 ? { ok: true } : { ok: false, why: `${id} minted for ${Math.round(seconds / D)} d, over its ${Math.round(c.maxSeconds / D)} d maximum` };
}
