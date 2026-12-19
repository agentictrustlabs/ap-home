// A fictional venue uses references, controlled terms and alternative document formats.
import { describe, expect, it } from 'vitest';
import { recordTypeOfClass, validateRecord, stateCheckOf, fieldsOfShape, type DomainShapeV1 } from '../../src/state-check.js';

const C = 'https://skills.demo/venue#';
const scorecard: DomainShapeV1 = { class: `${C}SeatingChart`, label: 'Seating Chart', fields: [
  { name: 'label', path: 'rdfs:label', minCount: 1 }, { name: 'resultOf', path: `${C}resultOf`, minCount: 1, maxCount: 1, class: `${C}CapacityReview` }, { name: 'seatRow', path: `${C}seatRow`, minCount: 1, class: `${C}RowCount` },
] };
const score: DomainShapeV1 = { class: `${C}RowCount`, label: 'Row Count', fields: [
  { name: 'label', path: 'rdfs:label', minCount: 1 }, { name: 'rowZone', path: `${C}rowZone`, minCount: 1, maxCount: 1, vocabulary: `${C}RoomZone`, allowed: ['balcony', 'main-floor'] },
  { name: 'chairs', path: `${C}chairs`, minCount: 1, maxCount: 1, allowed: ['0', '1', '2', '3', '4'] }, { name: 'supportedBy', path: `${C}supportedBy`, minCount: 1, class: `${C}RoomSurvey` }, { name: 'note', path: `${C}note` },
] };

describe('recordTypeOfClass — one rule for the writer and the reader', () => {
  it('uses the domain mapping when there is one, else namespace.kebab-class', () => {
    expect(recordTypeOfClass(`${C}SetupChecklist`)).toBe('venue.setup-checklist');
    expect(recordTypeOfClass(`${C}SeatingChart`, [{ recordType: 'venue.capacity', class: `${C}SeatingChart` }])).toBe('venue.capacity');
    expect(recordTypeOfClass('https://skills.demo/heart-coach/CarePlan')).toBe('heart-coach.care-plan');
  });
});

describe('validateRecord', () => {
  it('a scorecard missing its scores fails with the field named; a complete one passes', () => {
    expect(validateRecord({ label: 'Hall B seating chart', resultOf: 'urn:assess:1' }, scorecard)).toEqual({ valid: false, errors: ['missing "seatRow"'], uncited: 0 });
    expect(validateRecord({ label: 'x', resultOf: 'urn:assess:1', seatRow: ['urn:score:1'] }, scorecard).valid).toBe(true);
  });
  it('W5 — a score that cites nothing is uncited; a value outside the vocabulary is named; a label is a reference, a blank is not', () => {
    const r = validateRecord({ label: 'Main floor', rowZone: 'main-floor', chairs: '7', supportedBy: 'staff said so' }, score);
    expect(r.valid).toBe(false);
    // 2026-10-15 — a LABEL is a reference (the record contract names parts by label), so "staff said so" passes as the cited
    // evidence's label; only a blank reference fails. The vocabulary rule still holds.
    expect(r.errors).toEqual(['"chairs"="7" is not one of 0, 1, 2, 3, 4']);
    expect(validateRecord({ label: 'x', rowZone: 'balcony', chairs: '2', supportedBy: '  ' }, score).errors).toEqual(['"supportedBy" must reference a RoomSurvey (an IRI or its label)']);
    const un = validateRecord({ label: 'Main floor', rowZone: 'main-floor', chairs: '1' }, score);
    expect(un).toEqual({ valid: false, errors: ['missing "supportedBy"'], uncited: 1 });
    expect(validateRecord({ label: 'x', rowZone: 'balcony', chairs: '2', supportedBy: { label: 'interview, August' } }, score).valid).toBe(true);
  });
});

describe('stateCheckOf', () => {
  it('per expected class: exists · valid · errors; pass only when every class exists and validates; an unshaped class is checked for existence and said', () => {
    const r = stateCheckOf([{ iri: `${C}SeatingChart` }, { iri: `${C}RowCount` }, { iri: `${C}AccessMap` }], {
      [`${C}SeatingChart`]: { label: 'x', resultOf: 'urn:a', seatRow: ['urn:s'] },
      [`${C}RowCount`]: { label: 'x', rowZone: 'balcony', chairs: '2' },
    }, [scorecard, score]);
    expect(r.pass).toBe(false);
    expect(r.classes[`${C}SeatingChart`]).toEqual({ exists: true, valid: true, errors: [] });
    expect(r.classes[`${C}RowCount`]).toEqual({ exists: true, valid: false, errors: ['missing "supportedBy"'], uncited: 1 });
    expect(r.classes[`${C}AccessMap`]).toEqual({ exists: false, valid: false, errors: ['no record'] });
    expect(r.unshaped).toEqual([`${C}AccessMap`]);
    expect(fieldsOfShape(score)).toEqual({ required: ['rowZone', 'chairs', 'supportedBy'], quality: ['note'] });
  });
});
