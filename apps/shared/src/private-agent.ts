// Spec 470. Server-to-server transport. Only Home can attest the original
// credential ceremony. None of these inputs are accepted as a general session.
import { z } from 'zod';
import type { Hex } from 'viem';
export type PrivateAgentProof =
  | { kind: 'email'; hash: string; rotation: number; nonce: string }
  | { kind: 'passkey'; credentialIdDigest: Hex; x: Hex; y: Hex; challenge: Hex; signature: Hex }
  | { kind: 'siwe-eoa'; eoa: Hex; message: string; signature: Hex; nonce: string };
export interface PrivateAgentLogin {
  iss: string; aud: string; chainId: number; agent: Hex; proof: PrivateAgentProof;
}
export type PrivateMethod = PrivateAgentProof['kind'];
export type PrivateAgentAction =
  | { action: 'summary' | 'logout' }
  | { action: 'delegate'; delegate: Hex; displayName: string; confirm: true }
  | { action: 'withdraw'; grant: Hex }
  | { action: 'read'; grant: Hex; owner: Hex };
export type PrivateGrant = { grant: Hex; delegate: Hex; expires: number };
export type PrivateReply =
  | { action: 'summary'; method: PrivateMethod; agent: Hex; chainId: number; expires: number; grants: PrivateGrant[] }
  | { action: 'logout' | 'withdraw' }
  | { action: 'delegate'; record: PrivateGrant }
  | { action: 'read'; displayName: string };
export interface PrivateAgentGate {
  open(input: PrivateAgentLogin): Promise<{ session: Hex; agent: Hex; expires: number; method: PrivateMethod } | null>;
  state(input: { iss: string; chainId: number; agent: Hex }): Promise<'absent' | 'reserved' | 'deployed' | 'unavailable'>;
  act(input: { iss: string; chainId: number; agent: Hex; session: Hex; command: PrivateAgentAction }): Promise<PrivateReply | null>;
}

export const addr = z.string().regex(/^0x(?!0{40}$)[a-f0-9]{40}$/).transform(x => x as Hex);
const hash = z.string().regex(/^0x(?!0{64}$)[a-f0-9]{64}$/).transform(x => x as Hex);
export const privateDisplayName = z.string().min(1).max(160)
  .refine(v => v.trim() === v && !/[\p{Cc}\p{Cf}]/u.test(v));
const bytes = z.string().max(16386).regex(/^0x(?:[a-f0-9]{2})+$/).transform(v => v as Hex);
const email = z.strictObject({ hash: z.string().regex(/^[a-f0-9]{64}$/), rotation: z.literal(0) });
export const descriptor = z.strictObject({ chainId: z.int().positive(), address: addr, factory: addr,
  factoryCalldata: bytes, initializationDigest: hash });
export const enrolled = z.strictObject({
  plan: descriptor, subject: hash, method: z.enum(['email','passkey','siwe-eoa']),
  custody: email.extend({ signer: addr }).optional(),
});
export const signedGrant = z.strictObject({ delegate: addr, grant: hash, created: z.int().positive(), expires: z.int().positive(),
  salt: hash, displayName: privateDisplayName, signature: bytes, entitlement: bytes });
export const summary = z.strictObject({ session: hash, agent: addr, expires: z.int().positive(),
  method: z.enum(['email','passkey','siwe-eoa']) });
const grant = z.strictObject({ grant: hash, delegate: addr, expires: z.int().positive() });
export const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('summary') }), z.strictObject({ action: z.literal('logout') }),
  z.strictObject({ action: z.literal('delegate'), delegate: addr, displayName: privateDisplayName, confirm: z.literal(true) }),
  z.strictObject({ action: z.literal('withdraw'), grant: hash }),
  z.strictObject({ action: z.literal('read'), owner: addr, grant: hash }),
]);
export const reply = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('summary'), agent: addr, method: summary.shape.method,
    chainId: z.int().positive(), expires: z.int().positive(), grants: z.array(grant).max(32) }),
  z.strictObject({ action: z.literal('withdraw') }),
  z.strictObject({ action: z.literal('delegate'), record: grant }),
  z.strictObject({ action: z.literal('read'), displayName: z.string().min(1).max(160) }),
]);

export const sessionParts = z.tuple([addr, hash]);
