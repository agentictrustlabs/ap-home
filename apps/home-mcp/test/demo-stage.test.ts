import { expect, it } from 'vitest';
import app from '../src/index.js';

it.each([undefined, 'production', 'development ', 'undeclared'])('refuses demo connect outside a development estate (%s)', async (stage) => {
  const request = new Request('https://home-mcp.test/oauth/demo-connect', { method: 'POST' });
  const response = await app.fetch(request, { ESTATE_STAGE: stage, DEMO_CONNECT_ENABLED: 'true' } as never);
  expect(response.status).toBe(404);
});
