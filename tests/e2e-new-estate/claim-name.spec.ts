import { test, expect } from '@playwright/test';

// A NEW ESTATE, PROVED END TO END — against its live Home (ESTATE_HOME), on a town whose names are rooted at AP Commons.
// One of the demo people its build made (a fresh generated key, held only in the Home's secret) signs in, then claims
// a .me name that the estate pays for (its `demo-person` rule): the payment is made on the town's chain, the federation
// relays it, and AP Commons registers the name to her agent. Nothing here holds a key.
//
//   ESTATE_HOME=https://<estate>-home.vercel.app npx playwright test -c tests/e2e-new-estate/playwright.config.ts

const PERSON = process.env.E2E_PERSONA ?? 'maya';

test('a demo person signs in and claims a name the estate pays for, on AP Commons', async ({ page, request, baseURL }) => {
  test.skip(!baseURL, 'set ESTATE_HOME');
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // A new person's first visit must set her up whole: her vault key bound and her treasury made. Either failing is logged
  // by the Home as a warning (context/session.tsx); this test fails on it (fr-estate-8: Grace's vault_key_unauthorized).
  const setup: string[] = [];
  page.on('console', (m) => { if (m.type() === 'warning' && /\[(treasury|vault)\] .*(skipped|not activated|waits for)/.test(m.text())) setup.push(m.text().slice(0, 300)); });
  if (process.env.E2E_DEBUG) page.on('response', async (res) => { const m = res.request().method(); if (m !== 'GET' || /estate-pay|name|ticket/.test(res.url())) console.log('>>', res.status(), m, new URL(res.url()).pathname, (await res.text().catch(() => '')).slice(0, 400)); });
  if (process.env.E2E_DEBUG) page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log('console', m.type(), m.text().slice(0, 300)); });

  // 1. The estate is set up to pay: its Home publishes its federation services and a demo-person rule for names.
  const svc = await (await request.get(`${baseURL}/connect/estate-services`)).json();
  expect(svc.enabled, 'the Home offers federation services').toBe(true);
  expect(svc.coin.commonsChainId, 'names live on AP Commons, another chain').not.toBe(svc.coin.chainId);
  expect(Object.keys(svc.coin.commonsSubregistries)).toContain('me');
  expect(svc.credits.rules.some((r: { badge: string; kinds: string[] }) => r.badge === 'demo-person' && r.kinds.includes('naming'))).toBe(true);

  // 2. Sign in, as one of the estate's demo people.
  const signin = await request.post(`${baseURL}/connect/demo-signin`, { data: { handle: PERSON, client_id: 'demo-jp' } });
  expect(signin.ok(), 'demo sign-in').toBeTruthy();
  const who = await signin.json();
  const agent = String(who.agent).toLowerCase();
  await page.goto(`${baseURL}/you#session=${who.homeSession}&via=Wallet`);
  await page.waitForLoadState('networkidle');

  // 3. Claim a fresh .me name on AP Commons; the estate pays.
  await page.goto(`${baseURL}/naming`);
  const label = `${PERSON}${Date.now().toString(36).slice(-6)}`;
  await page.getByLabel('New .me name').fill(label);
  await expect(page.getByText(`${label}.me is free on AP Commons`)).toBeVisible({ timeout: 60_000 });
  // A person who has spent what the estate covers for her (a rerun on the same estate) is told so on the page: say THAT,
  // rather than time out waiting for "covers this" (found on fr-estate-8: Maya's third run, 20 APrim spent on two names).
  const covered = page.getByText(/covers this/), spent = page.getByText(/covers 0 more APrim/);
  await expect(covered.or(spent)).toBeVisible({ timeout: 60_000 });
  if (await spent.isVisible()) throw new Error(`${PERSON} has used what this estate covers for her: run with E2E_PERSONA=<another demo person> (grace, samuel, daniel)`);
  await page.getByRole('button', { name: /pays$/ }).click();
  await expect(page.getByText(`✓ ${label}.me is yours on AP Commons`)).toBeVisible({ timeout: 360_000 });
  // The name the run claimed — what the gate fixture names as this person's agent (FIXTURE_JSON `names`). Printed, and
  // written to E2E_CLAIMED_FILE when set, so the automation that runs this test reads it instead of looking it up.
  console.log(`claimed ${label}.me for ${PERSON}`);
  if (process.env.E2E_CLAIMED_FILE) (await import('node:fs')).writeFileSync(process.env.E2E_CLAIMED_FILE, `${label}.me\n`);
  expect(setup, 'her vault key and treasury were set up on her first visit').toEqual([]);

  // 4. AP Commons answers the name with her agent, through the federation's naming service.
  const naming = svc.coin.namingUrl;
  if (naming) {
    const n = await (await request.get(`${naming}/api/name/${label}.me`)).json();
    expect(JSON.stringify(n).toLowerCase()).toContain(agent);
  }
  expect(errors, 'no page errors').toEqual([]);
});
