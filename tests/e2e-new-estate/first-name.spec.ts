import { expect, test } from '@playwright/test';

// Exercise the actual first-name branch even when the demo roster has already been named.
// Only the browser's projection changes. No write, payment or reveal is requested by this test.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });
test('an unnamed deployed member checks a .me name at AP Commons', async ({ page, request, baseURL }) => {
  test.skip(!baseURL, 'set ESTATE_HOME');
  const signin = await request.post('/connect/demo-signin', { data: { handle: process.env.E2E_PERSONA ?? 'maya', client_id: 'demo-jp' } });
  expect(signin.ok()).toBeTruthy();
  const { homeSession } = await signin.json();
  await page.route('**/me/profile', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    expect(json.profile.deployed).toBe(true);
    await route.fulfill({ response, json: { ...json, profile: { ...json.profile, name: null } } });
  });
  await page.goto('/you#session=' + homeSession + '&via=Wallet');
  await page.waitForLoadState('networkidle');
  await page.goto('/naming');
  await expect(page.getByRole('heading', { name: 'Claim your .me name' })).toBeVisible({ timeout: 45_000 });
  await expect(page.getByRole('button', { name: 'Claim name', exact: true })).toHaveCount(0);
  await expect(page.getByText('Change the name this agent presents')).toHaveCount(0);
  const label = 'preview' + Date.now().toString(36);
  await page.getByLabel('New .me name').fill(label);
  await expect(page.getByText(label + '.me is free on AP Commons', { exact: false })).toBeVisible({ timeout: 60_000 });
});
