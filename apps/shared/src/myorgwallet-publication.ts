import {
  associationAttestationDigest,
  computeAttestationUid,
  CREDENTIAL_TYPE,
} from "@agenticprimitives/attestations";
import { buildExecuteCallData } from "@agenticprimitives/agent-account";
import {
  encodeFunctionData,
  keccak256,
  parseAbi,
  toBytes,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from "viem";

export const publicationSkill = "myorgwallet.attestation.publish";
export const publicationRegistry =
  "0xE135d506b9A9B62e0B5D4F682212c7224aa6566F" as const;
export const publicationAbi = parseAbi([
  "error AttestationNotFound()",
  "function assertAssociation((bytes32 schemaId,bytes32 credentialType,bytes32 credentialHash,bytes32 offchainCredentialStatusList,address subject,address issuer,bytes issuerSignature,uint256 salt) req) returns (bytes32)",
  "function getAttestation(bytes32 uid) view returns ((bytes32 uid,bytes32 schemaId,bytes32 credentialType,bytes32 credentialHash,bytes32 refUID,bytes32 bilateralConsentRef,bytes32 offchainCredentialStatusList,uint64 epochBucket,uint64 revocationEpochBucket,address subject,address party2,address issuer))",
  "function isValid(bytes32 uid) view returns (bool)",
]);
export type Publication = {
  person: Address;
  organization?: Address;
  hash: Hex;
  type: string;
  handle: string;
  expires: number;
};
export function personalAssertion(
  intent: Pick<Publication, "person" | "organization" | "hash" | "type">,
) {
  const holder = intent.organization ?? intent.person;
  const fields = {
    issuer: holder,
    subject: holder,
    schemaId: keccak256(toBytes("myorgwallet/" + intent.type)),
    credentialType: CREDENTIAL_TYPE.Evidence,
    credentialHash: intent.hash,
    offchainCredentialStatusList: zeroHash,
  };
  const salt = BigInt(intent.hash);
  const digest = associationAttestationDigest({
    ...fields,
    chainId: 34348n,
    verifyingContract: publicationRegistry,
  });
  const uid = computeAttestationUid({
    ...fields,
    salt,
    party2: zeroAddress,
    refUID: zeroHash,
  });
  return {
    fields,
    digest,
    uid,
    callData: (signature: Hex) =>
      buildExecuteCallData({
        to: publicationRegistry,
        value: 0n,
        data: encodeFunctionData({
          abi: publicationAbi,
          functionName: "assertAssociation",
          args: [{ ...fields, salt, issuerSignature: signature }],
        }),
      }),
  };
}
