import { describe, expect, it } from 'vitest';
import type { Hex32 } from '@agenticprimitives/verifiable-credentials';
import { issuerObserver, observerBody } from '../src/issuer-observer-port.js';

const question = { issuer: 'eip155:41:0x' + '1'.repeat(40), sequence: 3, commitment: ('0x' + 'c'.repeat(64)) as Hex32 };

describe('the observer, over HTTPS only', () => {
  it('sends exactly the issuer, the sequence and the commitment, in at most 512 bytes', async () => {
    const seen: { url: string; method?: string; type: string | null; body: string }[] = [];
    const observer = issuerObserver('https://observer.example/', async (url, init) => {
      seen.push({ url, method: init?.method, type: new Headers(init?.headers).get('content-type'), body: String(init?.body) });
      return Response.json({ type: url.endsWith('/observe') ? 'IssuerStatusReadbackV1' : 'IssuerPublicationObservationV1' });
    });
    // Whatever else the caller holds does not leave: a head's count and inventory digest are not members of the body.
    const held = { ...question, count: 12, inventoryDigest: '0x' + 'd'.repeat(64) };
    expect(await observer.observe(held)).toEqual({ type: 'IssuerStatusReadbackV1' });
    expect(await observer.observation(held)).toEqual({ type: 'IssuerPublicationObservationV1' });
    expect(seen.map((s) => s.method + ' ' + s.url)).toEqual(['POST https://observer.example/v1/observe', 'POST https://observer.example/v1/observation']);
    for (const s of seen) {
      expect(s.type).toBe('application/json');
      expect(Object.keys(JSON.parse(s.body))).toEqual(['issuer', 'sequence', 'commitment']);
      expect(JSON.parse(s.body)).toEqual(question);
      expect(s.body.length).toBeLessThanOrEqual(512);
    }
  });
  it('answers null for a 404, a redirect, a body that is not an object, and a call that fails', async () => {
    const over = (answer: () => Response) => issuerObserver('https://observer.example', async () => answer());
    expect(await over(() => new Response(null, { status: 404 })).observe(question)).toBeNull();
    expect(await over(() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example' } })).observation(question)).toBeNull();
    expect(await over(() => Response.json([1])).observe(question)).toBeNull();
    expect(await over(() => new Response('{')).observe(question)).toBeNull();
    expect(await over(() => { throw Error('down'); }).observe(question)).toBeNull();
  });
  it('asks nothing for a question that is not well formed, and needs an https origin', async () => {
    let asked = 0;
    const observer = issuerObserver('https://observer.example', async () => { asked++; return Response.json({}); });
    expect(await observer.observe({ ...question, sequence: 0 })).toBeNull();
    expect(await observer.observe({ ...question, commitment: ('0x' + '0'.repeat(64)) as Hex32 })).toBeNull();
    expect(await observer.observe({ ...question, issuer: 'eip155:41:0x' + 'A'.repeat(40) })).toBeNull();
    expect(asked).toBe(0);
    expect(() => observerBody({ ...question, sequence: 1.5 })).toThrow('observer_question_invalid');
    for (const url of [undefined, '', 'http://observer.example', 'https://observer.example/v1/observe']) expect(() => issuerObserver(url)).toThrow('observer_binding_invalid');
  });
});
