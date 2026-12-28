import { expect, it } from 'vitest';
import { reviewTarget, summaries } from './credential-review';
import type { JourneyView } from '@ap-home/shared/federated-home';

const state = '11111111-1111-4111-8111-111111111111';
const client = { client_id: 'reader', name: 'Reader', credentialReview:true, redirect_uris:['https://reader.example/'] };
it('accepts only a registered review app and its exact callback', () => {
  const q = '?from=reader&return=https://reader.example/&state='+state;
  expect(reviewTarget(q,[client])).toEqual({state,app:'Reader',origin:'https://reader.example'});
  expect(reviewTarget(q,[{...client,credentialReview:false}])).toBeNull();
  for (const value of [q.replace('reader.example','reader.example.invalid'),q.replace('reader.example/','reader.example/x'), q.replace(state,'')])
    expect(reviewTarget(value,[client])).toBeNull();
});
const agent = '0x'+'1'.repeat(40), issuer='did:web:estate.example:a:'+agent;
const held = {held:true, standing:'valid' as const, issuer, validFrom:'2020-02-01T12:00:00Z',validUntil:'2100-02-01T12:00:00Z'};
const web = {kind:'ready' as const, member:held, emailOffered:true, email:held};
it('keeps independent, estate and account proofs separate and sends no claims', () => {
  const fed = {email:'valid', emailIssuerDid:issuer, emailValidUntil:held.validUntil,name:'valid',nameValidUntil:held.validUntil,
    purchase:{quote:{name:'private.me'}}} as JourneyView;
  const rows = summaries(web,{kind:'ready',view:{...held,issuer:'did:pkh:eip155:1:'+agent}},fed);
  for (const k of ['member','email','independentEmail','name'] as const) expect(rows[k]).toMatchObject({status:'valid',method:'did:web'});
  expect(rows.accountEmail).toMatchObject({status:'valid',method:'did:pkh'});
  expect(rows.social.status).toBe('off');
  expect(JSON.stringify(rows)).not.toMatch(/0x111|private.me|quote|issuer/);
});
it('never converts a missing check or sign-in to verified status', () => {
  for (const change of [{issuer:agent},{held:false},{validUntil:held.validFrom},{standing:'suspended' as const},{standing:'revoked' as const}]) {
    const rows=summaries({...web,member:{...held,...change}}, {kind:'ready',view:held}, null);
    for (const k of ['member','accountEmail','name'] as const) expect(rows[k].status).not.toBe('valid');
  }
  expect(summaries({kind:'off'},{kind:'off'},'disabled').member.status).toBe('off');
});

it('keeps existing proof and separates missing issuer setup from a missing credential', () => {
  const read = { ...web, issuanceUnavailable: true as const, email: { held: false } };
  const rows = summaries(read, {kind:'off'}, 'disabled');
  expect(rows.member.status).toBe('valid');
  expect(rows.email.status).toBe('unavailable');
  expect(rows.accountEmail.status).toBe('off');
  expect(summaries({ ...read, member: { held:false }, emailOffered:false }, {kind:'off'}, 'disabled').member.status).toBe('unavailable');
});
