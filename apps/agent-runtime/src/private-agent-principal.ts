// A Google subject and an email hash always occupy distinct namespaces,
// even if their strings are identical. Only enrollment stores the raw subject.
import { z } from 'zod';
import { googleCustody } from '@ap-home/shared/private-agent';
import { accountDigest as digest } from '@agenticprimitives/verifiable-credentials/account';

export const emailCustody = z.strictObject({ hash: z.string().regex(/^[a-f0-9]{64}$/), rotation: z.literal(0) });
export const principal = z.union([emailCustody, googleCustody]);
export type CustodySubject = z.infer<typeof googleCustody> | { hash: string; rotation: number };

export function custodyIdentity(input: CustodySubject) {
  if ('iss' in input) {
    const { iss, sub } = googleCustody.parse(input);
    return { iss, sub };
  }
  if (typeof input.hash !== 'string' || !/^[a-f0-9]{64}$/.test(input.hash) ||
      !Number.isSafeInteger(input.rotation) || input.rotation < 0) throw Error('private_custody_subject_invalid');
  return { iss: 'email', sub: input.hash };
}

export function custodyDigest(scope: { iss: string; aud: string; chainId: number }, s: CustodySubject) {
  return 'iss' in s
    ? digest({ ...scope, method: 'google', issuer: s.iss, sub: s.sub })
    : digest({ ...scope, method: 'email', hash: s.hash });
}
