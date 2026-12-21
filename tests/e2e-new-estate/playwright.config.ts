import { defineConfig, devices } from '@playwright/test';
// A NEW estate, end to end, against its LIVE Home (ESTATE_HOME): a generated demo person signs in and claims a name.
export default defineConfig({
  testDir: '.', timeout: 600_000, workers: 1, reporter: 'list',
  use: { baseURL: process.env.ESTATE_HOME, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [{ name: 'desktop', use: { ...devices['Desktop Chrome'] } }],
  outputDir: 'artifacts',
});
