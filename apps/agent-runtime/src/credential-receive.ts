// AN ORGANIZATION RECEIVES A CREDENTIAL ABOUT ITSELF — op `credential.receive`.
//
// A validator (a Salt Exchange vetter) approves a validated registration at Home; MyOrgWallet issues it with the
// organization as its subject. Nobody but an organization's steward may write its vault, and no app writes a vault at
// all, so the credential is handed to the ORGANIZATION'S OWN OBJECT, which decides for itself and writes under its own
// grant (the payee's-receipt pattern, as `credential.request`). Whoever hands it over gains nothing: the object admits
// a credential only when, by its own checks,
//   1. it is a genuine MyOrgWallet issuance: the issuer key's grant is live on chain, the signature and the delivery
//      presentation verify (`verifyFreshWorkspaceCredential`, the same check Home runs on its own saves);
//   2. its subject is THIS organization;
//   3. it is a validated registration and nothing else, naming its validator;
//   4. the validator is recorded as a vetter by the Salt Exchange governing organization, asked of that object.
// It keeps one record per credential, `credential.received:<hash>`. A repeat is the same record. A full shelf refuses.
import type { Address, Hex, PublicClient } from "viem";
import {
  RECEIVED_CREDENTIAL_PREFIX,
  RECEIVED_CREDENTIAL_TYPE,
  validationDraftProblem,
  validatorRole,
  verifyFreshWorkspaceCredential,
  workspaceHash,
  type ReceivedCredentialV1,
} from "@ap-home/shared/myorgwallet-issuer";

export const RECEIVED_CREDENTIALS_CAP = 50;
const MAX_SD_JWT = 24000;

export interface CredentialReceiveDeps {
  client: PublicClient;
  /** The record types in this organization's vault. */
  list: () => Promise<string[]>;
  write: (recordType: string, record: ReceivedCredentialV1) => Promise<void>;
  /** The role the validator programme's governing organization records for this address, or null. */
  roleOf: (validator: string) => Promise<string | null>;
  now?: () => Date;
}
export type CredentialReceiveResult = { status: number; body: Record<string, unknown> };

export async function receiveCredential(
  deps: CredentialReceiveDeps,
  org: string,
  body: Record<string, unknown>,
): Promise<CredentialReceiveResult> {
  const refuse = (status: number, error: string, extra: Record<string, unknown> = {}) => ({ status, body: { ok: false, error, ...extra } });
  const { sdJwt, delivery, salt, binding } = body as { sdJwt?: unknown; delivery?: unknown; salt?: unknown; binding?: unknown };
  if (
    typeof sdJwt !== "string" || sdJwt.length > MAX_SD_JWT ||
    typeof delivery !== "string" || delivery.length > MAX_SD_JWT * 2 ||
    typeof salt !== "string" || !/^0x[0-9a-f]{64}$/.test(salt) ||
    !binding || typeof binding !== "object" || JSON.stringify(binding).length > 8000
  )
    return refuse(400, "sdJwt, delivery, salt and binding are required");
  const hash = workspaceHash(sdJwt);
  let draft;
  try {
    draft = await verifyFreshWorkspaceCredential(
      { sdJwt, delivery, salt: salt as Hex, binding: binding as ReceivedCredentialV1["binding"] },
      org as Address,
      hash,
      deps.client,
    );
  } catch (e) {
    return refuse(403, e instanceof Error ? e.message : "The credential failed verification.");
  }
  const problem = validationDraftProblem(draft);
  if (problem) return refuse(403, "An organization receives only a validated registration. " + problem);
  const validator = draft.claims.validator!;
  if (validator === org.toLowerCase()) return refuse(403, "An organization does not validate itself.");
  if ((await deps.roleOf(validator).catch(() => null)) !== validatorRole)
    return refuse(403, "Salt Exchange does not record the validator as a vetter.");
  const recordType = RECEIVED_CREDENTIAL_PREFIX + hash;
  const held = (await deps.list()).filter((t) => t.startsWith(RECEIVED_CREDENTIAL_PREFIX));
  if (held.includes(recordType)) return { status: 200, body: { ok: true, hash, recordType, received: false } };
  if (held.length >= RECEIVED_CREDENTIALS_CAP)
    return refuse(409, "This organization holds the most delivered credentials it keeps. Its steward can remove some.");
  await deps.write(recordType, {
    type: RECEIVED_CREDENTIAL_TYPE, hash, envelope: sdJwt, binding: binding as ReceivedCredentialV1["binding"],
    salt: salt as Hex, delivery, receivedAt: (deps.now?.() ?? new Date()).toISOString(), validator,
  });
  return { status: 200, body: { ok: true, hash, recordType, received: true } };
}
