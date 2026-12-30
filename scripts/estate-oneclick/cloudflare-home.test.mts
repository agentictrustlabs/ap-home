import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apSeries, cloudHomeChosen } from './cloudflare-home.mts';

const reserved = (id: string, town: string, host = 'home.example.org') => [
  { name: 'AP_HOME_ESTATE', type: 'plain_text', text: id },
  { name: 'AP_HOME_TOWN', type: 'plain_text', text: town },
  { name: 'AP_HOME_DOMAIN', type: 'plain_text', text: host },
  { name: 'AP_HOME_STORAGE', type: 'plain_text', text: 'd1' },
  { name: 'HOME_AUTH', type: 'd1', id: 'db-1' },
];
const base = { id: 'grace-chapel', town: 'hn-town', own: false, descriptorTown: true, dry: false };
const never = async () => { throw Error('the reservation must not be read'); };

test('the operator\'s reservation gives an estate of any name a Cloudflare Home', async () => {
  assert.equal(await cloudHomeChosen(base, async () => reserved('grace-chapel', 'hn-town')), true);
  assert.equal(await cloudHomeChosen(base, async () => null), false);
});

test('a Worker of the Home\'s name that is not this estate\'s reservation stops the build', async () => {
  for (const bindings of [reserved('other', 'hn-town'), reserved('grace-chapel', 'fr-town-2'), reserved('grace-chapel', 'hn-town').slice(0, -1), []])
    await assert.rejects(cloudHomeChosen(base, async () => bindings), /does not match/);
  await assert.rejects(cloudHomeChosen(base, async () => { throw Error('Could not read the Home reservation (403)'); }), /403/);
});

test('what is already settled is never asked again', async () => {
  assert.equal(await cloudHomeChosen({ ...base, own: true }, never), false);
  assert.equal(await cloudHomeChosen({ ...base, vercelProjectId: 'prj_1' }, never), false);
  assert.equal(await cloudHomeChosen({ ...base, declared: { homeProvider: 'cloudflare' } }, never), true);
  assert.equal(await cloudHomeChosen({ ...base, declared: {} }, never), false);
  assert.equal(await cloudHomeChosen({ ...base, descriptorTown: false }, never), false);
  assert.equal(await cloudHomeChosen({ ...base, dry: true }, never), false);
});

test('numbered pilot estates keep their Cloudflare Home, declared or not', async () => {
  assert.equal(apSeries('ap5-estate'), true);
  for (const id of ['ap0-estate', 'ap05-estate', 'ap5-town', 'courage-classic']) assert.equal(apSeries(id), false);
  assert.equal(await cloudHomeChosen({ ...base, id: 'ap5-estate' }, never), true);
  assert.equal(await cloudHomeChosen({ ...base, id: 'ap1-estate', declared: {} }, never), true);
  assert.equal(await cloudHomeChosen({ ...base, id: 'ap5-estate', dry: true, descriptorTown: false }, never), true);
  assert.equal(await cloudHomeChosen({ ...base, id: 'ap5-estate', own: true }, never), false);
  assert.equal(await cloudHomeChosen({ ...base, id: 'ap5-estate', vercelProjectId: 'prj_1' }, never), false);
});
