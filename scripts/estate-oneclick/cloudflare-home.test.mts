import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apSeries, cloudHomeChosen, expressHome } from './cloudflare-home.mts';

const base = { id: 'grace-chapel', own: false };

test('a new estate of any name gets a Cloudflare Home unless Vercel is expressly chosen', () => {
  assert.equal(cloudHomeChosen(base), true);
  assert.equal(cloudHomeChosen({ ...base, id: 'ap5-estate' }), true);
  assert.equal(cloudHomeChosen({ ...base, express: 'cloudflare' }), true);
  assert.equal(cloudHomeChosen({ ...base, express: 'vercel' }), false);
  assert.equal(cloudHomeChosen({ ...base, id: 'ap5-estate', express: 'vercel' }), false);
});

test('what is already settled stays as it is', () => {
  assert.equal(cloudHomeChosen({ ...base, own: true }), false);
  assert.equal(cloudHomeChosen({ ...base, vercelProjectId: 'prj_1' }), false);
  assert.equal(cloudHomeChosen({ ...base, declared: { homeProvider: 'cloudflare' } }), true);
  assert.equal(cloudHomeChosen({ ...base, declared: {} }), false);
  assert.equal(cloudHomeChosen({ ...base, declared: { homeProvider: 'vercel' }, express: 'vercel' }), false);
  // The numbered pilot estates were Cloudflare before declarations recorded it.
  assert.equal(apSeries('ap1-estate'), true);
  for (const id of ['ap0-estate', 'ap05-estate', 'ap5-town', 'courage-classic']) assert.equal(apSeries(id), false);
  assert.equal(cloudHomeChosen({ ...base, id: 'ap1-estate', declared: {} }), true);
});

test('a declared Home never changes provider', () => {
  assert.throws(() => cloudHomeChosen({ ...base, declared: {}, express: 'cloudflare' }), /change of Home provider/);
  assert.throws(() => cloudHomeChosen({ ...base, declared: { homeProvider: 'cloudflare' }, express: 'vercel' }), /change of Home provider/);
});

test('an express choice is exactly cloudflare or vercel, and the request and operator agree', () => {
  assert.equal(expressHome(undefined, ''), undefined);
  assert.equal(expressHome('vercel', undefined), 'vercel');
  assert.equal(expressHome(undefined, 'cloudflare'), 'cloudflare');
  assert.equal(expressHome('vercel', 'vercel'), 'vercel');
  assert.throws(() => expressHome('Vercel'), /cloudflare or vercel/);
  assert.throws(() => expressHome('vercel', 'cloudflare'), /different/);
});
