import { it, expect } from 'vitest';
import { PERSON_LIST_ACTS } from '@agenticprimitives/context';
import { NOT_PLAN_STEPS } from '../src/endeavor-authority-steps.js';

it('every write to a person\'s own list is named as an omission from endeavor work', () => {
  expect(PERSON_LIST_ACTS.size).toBe(9);
  for (const id of PERSON_LIST_ACTS) expect(NOT_PLAN_STEPS, id).toContain(id);
});
