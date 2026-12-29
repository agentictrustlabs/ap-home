// Spec 470. A grant names one owner-approved projection of a private profile.
// Recheck the projection independently inside the protected station. Only the
// station's final transaction, after the recipient's session check, can release it.
import { z } from 'zod';
import { keccak256, type Hex } from 'viem';
import { buildMethodAuthorityCaveats, hashDelegation, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { accountDigest as digest } from '@agenticprimitives/verifiable-credentials/account';
import { addr, enrolled, signedGrant } from '@ap-home/shared/private-agent';
import type { PrivateAgentPorts, PrivateAgentReader } from './private-agent-gate.js';
import type { MembershipSql } from './organization-member-sql.js';

export type PrivateAgentStorageEnv = { PRIVATE_AGENT_VAULT: PrivateAgentPorts['vault'] };
type Settings = Pick<PrivateAgentPorts, 'issuer' | 'audience' | 'chainId' | 'factory' | 'agreementDigest' | 'manager' | 'enforcers'>;
const method = 'agent.profile.displayName.read';
const hash = z.string().regex(/^0x(?!0{64}$)[a-f0-9]{64}$/).transform(x => x as Hex);
const access = z.strictObject({ owner: addr, actor: addr, grant: hash, expires: z.int().positive() });

export function privateAgentStorage(env: PrivateAgentStorageEnv, sql: MembershipSql, config: Settings,
  reader: PrivateAgentReader, now = () => Math.floor(Date.now() / 1000)): Pick<PrivateAgentPorts, 'vault' | 'resource'> {
  const vault = env.PRIVATE_AGENT_VAULT;
  if (!vault) throw Error('private_vault_binding_required');
  const { issuer: iss, audience: aud, chainId, factory, agreementDigest, manager } = config;
  const enforcers = Object.freeze({ ...config.enforcers });
  const scope = { iss, aud, chainId };
  const pin = digest({ ...scope, factory, manager, agreementDigest, enforcers });
  const account = (agent: Hex) => digest({ ...scope, agent });
  const resource: PrivateAgentPorts['resource'] = {
    async displayName(request) {
      try {
        const { owner, actor, grant, expires } = access.parse(request);
        if (owner === actor || expires <= now()) return null;
        const source = account(owner), recipient = account(actor);
        // One snapshot covers grant, configuration and both enrollment pins.
        // Repeat it after every asynchronous release check has completed.
        const authorized = () => sql.exec(
          `SELECT a.subject AS subject,a.plan AS plan,b.plan AS recipientPlan
           FROM private_agent_grants g
           JOIN private_agent_pins a ON g.account=a.account AND a.frozen=0
           JOIN private_agent_pins b ON g.recipient=b.account AND b.frozen=0
           JOIN private_agent_config c ON c.id=1 AND c.digest=?
           WHERE g.id=? AND g.account=? AND g.recipient=? AND g.withdrawn=0 AND g.expires=? AND g.expires>?`,
          pin, grant, source, recipient, expires, now())[0];
        const before = authorized();
        if (!before || !hash.safeParse(before.recipientPlan).success) return null;
        const [enrollment, record] = await Promise.all([
          vault.read(owner, hash.parse(before.plan)), vault.read(owner, grant),
        ]);
        const person = enrolled.parse(enrollment), g = signedGrant.parse(record), { plan } = person;
        if (digest(person) !== before.plan || person.subject !== before.subject || person.method !== 'email' ||
            !person.custody || !('hash' in person.custody) || digest({ ...scope, method: 'email', hash: person.custody.hash }) !== person.subject ||
            plan.address !== owner || plan.chainId !== chainId || plan.factory !== factory ||
            plan.initializationDigest !== keccak256(plan.factoryCalldata) || g.delegate !== actor ||
            g.grant !== grant || g.expires !== expires || g.created > now() || expires !== g.created + 900 ||
            expires <= now()) return null;
        const delegation = hashDelegation({
          delegator: owner, delegate: actor, authority: ROOT_AUTHORITY, signature: '0x', salt: BigInt(g.salt),
          caveats: buildMethodAuthorityCaveats({ target: owner, method, enforcers,
            window: { validAfter: g.created, validUntil: expires - 1 } }),
        }, chainId, manager);
        if (delegation !== grant) return null;
        const permission = digest({
          profile: 'ap-private-profile-field-v2', ...scope, agreementDigest, manager, owner, actor,
          grant, method, resource: 'agent.profile', field: 'displayName', uses: 1, expires,
          displayNameDigest: digest({ displayName: g.displayName }),
        });
        const [delegated, consent, ownerState, recipientState] = await Promise.all([
          reader.verify({ plan, purpose: 'delegation-grant', digest: delegation, wrapper: g.signature }),
          reader.verify({ plan, purpose: 'account-signature', digest: permission, wrapper: g.entitlement }),
          reader.state(owner), reader.state(actor),
        ]);
        if (delegated !== true || consent !== true || ownerState !== 'undeployed' || recipientState !== 'undeployed')
          return null;
        const after = authorized();
        return after && after.subject === before.subject && after.plan === before.plan &&
          after.recipientPlan === before.recipientPlan && now() >= g.created && now() < expires ? g.displayName : null;
      } catch { return null; }
    },
  };
  return { vault, resource };
}
