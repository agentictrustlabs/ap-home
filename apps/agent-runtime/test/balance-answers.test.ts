// A FACT WORD HAS TO BE ONE ONLY A MONEY QUESTION USES. `treasury.balance.read` declares the words a balance question
// names its fact with, and spec 371's admission rule refuses a plan that answers such a question with some other read.
// A room capacity calculation can ask "by how much" without asking for a balance.
import { describe, it, expect } from 'vitest';
import { questionAnsweredByRead } from '@agenticprimitives/orchestration';
import { BALANCE_READ_TOOL } from '../src/balance-read.js';

const ROOM_SIZE = { id: 'venue.room.measure', description: 'measure venue sizes', inputSchema: { type: 'object', properties: {} } } as const;
const run = (goal: string) => questionAnsweredByRead({ intent: { goal }, plan: { steps: [{ toolId: ROOM_SIZE.id, args: {} }] }, tools: [BALANCE_READ_TOOL, ROOM_SIZE as never] });

describe('treasury.balance.read answers', () => {
  it('does not claim a room capacity calculation that asks "by how much"', async () => {
    expect(await run('Compare the floors. Which room is larger and by how much?')).toEqual([]);
    expect(await run('How much did attendance increase after adding a second room?')).toEqual([]);
  });
  it('still claims a money question a different read would answer wrongly', async () => {
    for (const q of ['how much money do we have', 'what is the balance', 'how much is in the missio nexus treasury?', 'how much do we have in our treasury']) {
      const v = await run(q);
      expect(v.map((x) => x.code), q).toEqual(['QUESTION_NOT_ANSWERED']);
      expect(v[0]!.toolId).toBe('treasury.balance.read');
    }
  });
});
