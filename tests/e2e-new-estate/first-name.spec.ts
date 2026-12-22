import { expect, test } from '@playwright/test';

// Exercise the actual first-name branch even when the demo roster has already been named.
// Only the browser's projection changes. No write, payment or reveal is requested by this test.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });
test('an unnamed deployed member checks a .me name at AP Commons', async ({ page, request, baseURL }) => {
  test.skip(!baseURL, 'set ESTATE_HOME');
  const signin = await request.post('/connect/demo-signin', { data: { handle: process.env.E2E_PERSONA ?? 'maya', client_id: 'demo-jp' } });
  expect(signin.ok()).toBeTruthy();
  const { homeSession } = await signin.json();
  const services = await (await request.get('/connect/estate-services')).json();
  if (services.memberNames?.eligibility === 'development-member') {
    const preview = await request.post('/connect/estate-pay', {
      headers: { authorization: 'Bearer ' + homeSession },
      data: { kind: 'naming', tld: 'me', label: 'previewmember', preview: true },
    });
    // Existing roster members may have already used their one name. The same
    // on-chain counter must still apply, without requiring a badge.
    const result = await preview.json();
    if (preview.ok()) {
      expect(result.eligibility).toBe('development-member');
      expect(result.badge).toBeUndefined();
    } else expect(result.error).toBe('over_limit');
  }
  await page.route('**/me/profile', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    expect(json.profile.deployed).toBe(true);
    await route.fulfill({ response, json: { ...json, profile: { ...json.profile, name: null } } });
  });
  try {
    await page.goto('/you#session=' + homeSession + '&via=Wallet');
    await page.waitForLoadState('networkidle');
    await page.goto('/naming');
    // The independent roots lookup can finish after the first claim form appears.
    await expect(page.getByText('Reading the names this agent holds…')).toHaveCount(0, { timeout: 45_000 });
    await expect(page.getByRole('heading', { name: 'Claim your .me name' })).toBeVisible({ timeout: 45_000 });
    await expect(page.getByRole('button', { name: 'Claim name', exact: true })).toHaveCount(0);
    await expect(page.getByLabel('New .me name')).toHaveCount(1);
    const label = 'preview' + Date.now().toString(36);
    await page.getByLabel('New .me name').fill(label);
    await expect(page.getByText(label + '.me is free on AP Commons', { exact: false })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByLabel('New .me name')).toHaveCount(1);
  } finally {
    await page.unrouteAll({ behavior: 'wait' });
  }
});
