// Exercise the demo holder's own native account and an ephemeral, in-memory workload key.
import assert from 'node:assert/strict';
import { createPublicClient, http, parseAbi } from 'viem';
import { buildSignedClientKeyBinding, verifySignedClientKeyBinding } from '@agenticprimitives/agent-profile';
import { rfc7638Thumbprint, workloadIdentifierFor } from '@agenticprimitives/admission';
import { chainId, fixtureAccount, home, post, runtime } from '../../../scripts/lib/faithnet-demo-grant.mts';

const owner = await fixtureAccount('alice');
const scope = 'workload';
const client = createPublicClient({ transport: http(runtime + '/rpc'), cacheTime: 0 });
assert.equal(await client.getChainId(), chainId);
const block = await client.getBlock();
const abi = parseAbi(['function custodyEpoch() view returns (uint64)', 'function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)']);
const epoch = Number(await client.readContract({ address: owner.actor, abi, functionName: 'custodyEpoch', blockNumber: block.number }));
const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign','verify']) as CryptoKeyPair;
const thumbprint = await rfc7638Thumbprint(await crypto.subtle.exportKey('jwk', pair.publicKey));
assert.ok(thumbprint);
const now = Math.floor(Date.now()/1000);
const self = await fetch(runtime + '/workload-identities/me', { headers: { authorization: 'Bearer ' + owner.token }, redirect: 'error' });
assert.equal(self.status, 200);
const { agentId, identifier } = await self.json();
assert.equal(agentId, 'eip155:' + chainId + ':' + owner.actor);
assert.equal(identifier, workloadIdentifierFor(agentId, 'faithnet.io').value);
const signed = await buildSignedClientKeyBinding({ binding: { canonicalAgentId: agentId, scope, clientId: 'https://door-faithnet.ap-federation.faithnet.io',
  jwkThumbprint: thumbprint, alg: 'ES256', custodyEpoch: epoch, notBefore: now, notAfter: now + 120 },
  chainId, smartAgent: owner.actor, posture: { naming: 'private' }, signer: async digest => {
    const r = await post(home + '/connect/persona-sign', { digest }, { authorization: 'Bearer ' + owner.token });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.match(body.signature, /^0x[0-9a-f]+$/i);
    return body.signature;
  } });
const verified = await verifySignedClientKeyBinding(signed, { currentCustodyEpoch: epoch, expectScope: scope, expectThumbprint: thumbprint,
  erc1271Verifier: { verifyHash: async ({ address, hash, signature }) => {
    assert.equal(address.toLowerCase(), owner.actor);
    return (await client.readContract({ address: owner.actor, abi, functionName: 'isValidSignature', args: [hash, signature], blockNumber: block.number })) === '0x1626ba7e';
  } } });
assert.ok(verified.ok, 'expected the demo account to validate the workload binding');
const challenge = crypto.getRandomValues(new Uint8Array(32));
const alg = { name: 'ECDSA', hash: 'SHA-256' };
const proof = await crypto.subtle.sign(alg, pair.privateKey, challenge);
assert.equal(await crypto.subtle.verify(alg, pair.publicKey, proof, challenge), true);
assert.equal((await client.getBlock({ blockNumber: block.number })).hash, block.hash);
console.log(JSON.stringify({ checkedAt: new Date().toISOString(), chainId, fixture: owner.handle, scope, bindingLifetimeSeconds: 120,
  custodyEpoch: epoch, block: Number(block.number), blockHash: block.hash, homeSelfIdentityMatched: true, accountSignatureVerified: true,
  ephemeralKeyPossessionVerified: true, submittedRegistryTransaction: false, presentedAtFederationDoor: false }, null, 2));
