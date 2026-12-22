// A fictional venue uses references, controlled terms and alternative document formats.
import { describe, it, expect } from 'vitest';
import { stateCheckOf, validateRecord, type DomainShapeV1 } from '../src/state-check.js';

const NS = 'https://skills.demo/venue#';
const playbook: DomainShapeV1 = { class: `${NS}SetupChecklist`, label: 'Setup Checklist', fields: [
  { name: 'label', path: 'rdfs:label', minCount: 1 },
  { name: 'equipmentFrom', path: `${NS}equipmentFrom`, minCount: 1, class: `${NS}EquipmentList` },
  { name: 'roomType', path: `${NS}roomType`, minCount: 1, allowed: ['studio', 'gallery'] },
] };
const notice: DomainShapeV1 = { class: `${NS}PrintedNotice`, label: 'Printed Notice', fields: [{ name: 'usesSlot', path: `${NS}usesSlot`, minCount: 1, class: `${NS}HallSlot` }] };
const calendarEntry: DomainShapeV1 = { class: `${NS}CalendarEntry`, label: 'Calendar Entry', fields: [{ name: 'usesSlot', path: `${NS}usesSlot`, minCount: 1, class: `${NS}HallSlot` }] };

describe('a reference by label is a reference', () => {
  it('accepts the referenced artifact\'s label, an IRI, or an object; refuses a blank', () => {
    expect(validateRecord({ label: 'Setup', equipmentFrom: 'Equipment List — Folding chairs', roomType: 'studio' }, playbook).valid).toBe(true);
    expect(validateRecord({ label: 'Setup', equipmentFrom: `${NS}inv-1`, roomType: 'studio' }, playbook).valid).toBe(true);
    expect(validateRecord({ label: 'Setup', equipmentFrom: { label: 'inventory' }, roomType: 'studio' }, playbook).valid).toBe(true);
    const blank = validateRecord({ label: 'Setup', equipmentFrom: '   ', roomType: 'studio' }, playbook);
    expect(blank.valid).toBe(false); expect(blank.errors[0]).toMatch(/must reference a EquipmentList/);
  });
  it('still holds a controlled value to its notations', () => {
    expect(validateRecord({ label: 'Setup', equipmentFrom: 'inv', roomType: 'sev-9' }, playbook).errors[0]).toMatch(/not one of/);
  });
});

describe('an alternative group is satisfied by any one member', () => {
  const expected = [{ iri: `${NS}PrintedNotice`, alternative: 'draft' }, { iri: `${NS}CalendarEntry`, alternative: 'draft' }];
  it('passes with a valid notice and no calendar entry, and says what satisfied the group', () => {
    const sc = stateCheckOf(expected, { [`${NS}PrintedNotice`]: { usesSlot: 'Hall Slot — Hall Two' } }, [notice, calendarEntry]);
    expect(sc.pass).toBe(true);
    expect(sc.classes[`${NS}CalendarEntry`]).toMatchObject({ exists: false, valid: true, satisfiedBy: `${NS}PrintedNotice` });
  });
  it('fails when no member is there, and when the only member present is invalid', () => {
    expect(stateCheckOf(expected, {}, [notice, calendarEntry]).pass).toBe(false);
    expect(stateCheckOf(expected, { [`${NS}PrintedNotice`]: { label: 'notice' } }, [notice, calendarEntry]).pass).toBe(false);
  });
  it('a class outside any group is still required on its own', () => {
    const sc = stateCheckOf([...expected, { iri: `${NS}SetupChecklist` }], { [`${NS}PrintedNotice`]: { usesSlot: 'x' } }, [notice, calendarEntry, playbook]);
    expect(sc.pass).toBe(false);
  });
});
