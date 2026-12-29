// Each AP1 verifier receives the signed, bounded enrollment request. It checks
// the original controller and the exact planned account at its own final head.
// The private receipt stays inside the issuance path. No PII or SIWE message.
import { decodeFunctionData, keccak256, recoverMessageAddress, serializeErc6492Signature, toHex } from 'viem';
import { agentAccountFactoryAbi } from '@agenticprimitives/agent-account';
import { reservedAuthorization, reservedOperation, reservedRequestDigest, reservedTerms,
  type ReservedAuthorization } from '@ap-home/shared/person-access';
import { estateCredentialType, isReservedReceipt, type EstateEvidenceOrder } from './estate-credential-types.js';
import { verifyPrivatePasskey } from './private-agent-passkey.js';
import { createPrivateAgentReader } from './private-agent-reader.js';
import { settings } from './private-agent-ap1.js';
import { ap1 } from './private-agent-reader-ap1.js';
import type { PrivateAgentReader } from './private-agent-gate.js';

export const encodeReserved = (authorization: ReservedAuthorization) =>
  Buffer.from(JSON.stringify(reservedAuthorization.parse(authorization)), 'utf8').toString('base64url');

export function decodeReserved(receipt: string) {
  if (!isReservedReceipt(receipt)) throw Error('reserved_receipt');
  const auth = reservedAuthorization.parse(JSON.parse(Buffer.from(receipt, 'base64url').toString('utf8')));
  if (encodeReserved(auth) !== receipt) throw Error('reserved_encoding');
  return auth;
}

export async function verifiedReservedControl(reader: Pick<PrivateAgentReader, 'verify'>, auth: ReservedAuthorization) {
  const { proof, signature, plan } = reservedAuthorization.parse(auth);
  if (proof.owner !== plan.address || plan.factory !== settings.factory || proof.chainId !== plan.chainId ||
      proof.initializationDigest !== plan.initializationDigest || keccak256(plan.factoryCalldata) !== plan.initializationDigest)
    return false;
  const digest = reservedRequestDigest(proof);
  const call = decodeFunctionData({ abi: agentAccountFactoryAbi, data: plan.factoryCalldata });
  if (call.functionName !== 'createAgentAccount') return false;
  const init = call.args[0];
  if (proof.method === 'passkey') {
    if (init.custodians.length || !await verifyPrivatePasskey({
      kind:'passkey', signature, challenge:digest, credentialIdDigest:init.initialPasskeyCredentialIdDigest,
      x:toHex(init.initialPasskeyX,{size:32}), y:toHex(init.initialPasskeyY,{size:32}),
    }, proof.iss)) return false;
  } else {
    const signer = init.custodians[0]?.toLowerCase();
    if (!signer || init.custodians.length !== 1 || (proof.controller !== null && proof.controller !== signer) ||
        signature.length !== 132 || (await recoverMessageAddress({ message:{raw:digest}, signature })).toLowerCase() !== signer)
      return false;
  }
  const wrapper = serializeErc6492Signature({ address:plan.factory, data:plan.factoryCalldata, signature });
  return await reader.verify({ plan, wrapper, purpose:'account-signature', digest }) === true;
}

type ReaderEnv = Parameters<typeof createPrivateAgentReader>[0] & { TOWN_EPOCH?: string };
export function reservedVerifier(env: ReaderEnv) {
  return async (order: EstateEvidenceOrder): Promise<boolean> => {
    try {
      const evidence = order.evidence as { kind: string; receipt: string };
      if (env.TOWN_EPOCH !== ap1.epoch || evidence?.kind !== 'reserved-session' || Object.keys(evidence).length !== 2) return false;
      const auth = decodeReserved(evidence.receipt), p = auth.proof;
      const { pins } = estateCredentialType('reserved').profile(reservedTerms.iss);
      const fresh = () => p.created <= Math.floor(Date.now()/1000) && p.expires > Math.floor(Date.now()/1000);
      if (!fresh() || p.definitionDigest !== pins.definitionDigest || p.policyDigest !== pins.policyDigest ||
          p.estate !== order.estate || p.chainId !== order.chainId || p.owner !== order.member ||
          p.created !== order.observedAt || reservedOperation(p) !== order.operation) return false;
      return await verifiedReservedControl(createPrivateAgentReader(env,settings), auth) && fresh();
    } catch { return false; }
  };
}
