import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIssuerDidDocument, issuerDidWeb } from '@agenticprimitives/registry-kit';
import { readIssuerResource, verifyPublishedDid } from '../lib/issuer-check.mts';

test('issuer verification starts from the configured Home, even before the registry-kit upgrade', () => {
  const address = '0x' + '1'.repeat(40);
  const expected = issuerDidWeb('home.example', address);
  const view = { accounts: ['eip155:1:' + address], facets: [] };
  const doc = (host: string) => buildIssuerDidDocument({ host, address }, view);
  assert.equal(verifyPublishedDid(doc('home.example'), view, expected).ok, true);
  assert.equal(verifyPublishedDid(doc('other.example'), view, expected).ok, false);
});

test('publications refuse redirection and oversized bodies and retain the exact media type', async () => {
  const url = 'https://home.example/a/issuer/did.json';
  const r = await readIssuerResource(url, async (_, opts) => {
    assert.equal(opts?.redirect, 'manual');
    return new Response('{}', { headers: { 'Content-Type': 'application/did+json; charset=utf-8' } });
  });
  assert.deepEqual(r, { status: 200, text: '{}', mediaType: 'application/did+json' });
  await assert.rejects(readIssuerResource(url, async () => Response.redirect('https://another.example/')), /redirect/);
  await assert.rejects(readIssuerResource(url, async () => new Response('x'.repeat(1048577))), /MiB/);
});
