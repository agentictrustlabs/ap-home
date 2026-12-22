// Spec 418 A2 — what the outcome check asks the answer to have delivered: the intermediate step's class and the terminal
// skill's products, never a PART of a whole the same skill produces (`within`, from an ontology object property).
import { describe, expect, it } from 'vitest';
import { expectedDeliversOf } from '../../src/harness-run.js';

const C = 'https://skills.demo/venue#';
const skills = [
  { id: 'assess', produces: [{ iri: `${C}EquipmentList`, label: 'Equipment List' }] },
  { id: 'incident', produces: [{ iri: `${C}SetupChecklist`, label: 'Setup Checklist' }, { iri: `${C}SetupTask`, label: 'Setup Task', within: `${C}SetupChecklist` }, { iri: `${C}PostMortemTemplate`, label: 'Post-Mortem Template', within: `${C}SetupChecklist` }] },
];

describe('expectedDeliversOf', () => {
  it('asks for the intermediate artifact and the whole, not its parts', () => {
    expect(expectedDeliversOf([{ tool: 'assess', for: `${C}EquipmentList` }, { tool: 'incident' }], skills).map((x) => x.iri)).toEqual([`${C}EquipmentList`, `${C}SetupChecklist`]);
    expect(expectedDeliversOf([{ tool: 'assess', for: `${C}EquipmentList` }, { tool: 'incident' }], skills).map((x) => !!x.required)).toEqual([true, false]);
  });
  it('keeps a part whose whole the skill does not produce', () => {
    const lone = [{ id: 'x', produces: [{ iri: `${C}SetupTask`, label: 'Setup Task', within: `${C}SetupChecklist` }] }];
    expect(expectedDeliversOf([{ tool: 'x' }], lone).map((x) => x.iri)).toEqual([`${C}SetupTask`]);
  });
  // A single group accepts a printed notice or a calendar entry.
  it('carries a terminal product\'s alternative group; an intermediate is required, never "one of"', () => {
    const drafter = [
      { id: 'track', produces: [{ iri: `${C}HallSlot`, label: 'Hall Slot', alternative: 'stray' }] },
      { id: 'draft', produces: [{ iri: `${C}PrintedNotice`, label: 'Printed Notice', alternative: 'notice-format' }, { iri: `${C}CalendarEntry`, label: 'Calendar Entry', alternative: 'notice-format' }, { iri: `${C}DoorLabel`, label: 'Door Label' }] },
    ];
    expect(expectedDeliversOf([{ tool: 'track', for: `${C}HallSlot` }, { tool: 'draft' }], drafter)).toEqual([
      { iri: `${C}HallSlot`, label: 'Hall Slot', required: true },
      { iri: `${C}PrintedNotice`, label: 'Printed Notice', alternative: 'notice-format' },
      { iri: `${C}CalendarEntry`, label: 'Calendar Entry', alternative: 'notice-format' },
      { iri: `${C}DoorLabel`, label: 'Door Label' },
    ]);
  });
});

// 2026-10-14 (W2) — the GOLD plan's expectation: the expert's plan decides the classes, not the agent's.
import { expectedDeliversOfGold } from '../../src/harness-run.js';
describe('expectedDeliversOfGold', () => {
  const drafter = [
    { id: 'venue.halls.lookup', produces: [{ iri: `${C}HallDirectory`, label: 'Hall Directory' }, { iri: `${C}HallSlot`, label: 'Hall Slot' }] },
    { id: 'venue.opening.notice', produces: [{ iri: `${C}PrintedNotice`, label: 'Printed Notice', alternative: 'notice-format' }, { iri: `${C}CalendarEntry`, label: 'Calendar Entry', alternative: 'notice-format' }, { iri: `${C}DoorLabel`, label: 'Door Label' }] },
    { id: 'venue.directions.write', produces: [{ iri: `${C}TravelGuide`, label: 'Travel Guide' }, { iri: `${C}RouteOption`, label: 'Route Option', within: `${C}TravelGuide` }] },
  ];
  it('a chain: every intermediate product required, the terminal products candidates with their alternative group', () => {
    const r = expectedDeliversOfGold({ plan: ['venue.halls.lookup', 'venue.opening.notice'] }, drafter);
    expect(r.unknown).toEqual([]);
    expect(r.expected).toEqual([
      { iri: `${C}HallDirectory`, label: 'Hall Directory', required: true }, { iri: `${C}HallSlot`, label: 'Hall Slot', required: true },
      { iri: `${C}PrintedNotice`, label: 'Printed Notice', alternative: 'notice-format' }, { iri: `${C}CalendarEntry`, label: 'Calendar Entry', alternative: 'notice-format' }, { iri: `${C}DoorLabel`, label: 'Door Label' },
    ]);
  });
  it('a missing input is an expectation to NAME it; a clarify case expects the ask-which; a part of a whole is left out; an unknown capability is named', () => {
    const r = expectedDeliversOfGold({ plan: ['venue.directions.write', 'venue.nope'], missing: [`${C}AddressList`], behaviour: 'clarify' }, drafter, [{ iri: `${C}AddressList`, label: 'Address List', terms: ['fact base'] }]);
    expect(r.unknown).toEqual(['venue.nope']);
    expect(r.expected.map((x) => [x.iri, x.kind ?? 'delivered', !!x.required])).toEqual([
      [`${C}TravelGuide`, 'delivered', true], [`${C}AddressList`, 'named-missing', true], ['urn:ap:outcome:asked-which', 'asked-which', true],
    ]);
  });
});

// 2026-10-14 (W0) — a domain record effect writes the emitted record to the asker's vault; a class with no record is a
// failed effect by name; every other effect goes to the base sink.
import { withDomainRecordEffects } from '../../src/harness-run.js';
describe('withDomainRecordEffects', () => {
  const ASKER = '0x' + '11'.repeat(20);
  const e = (effect: unknown, result: unknown) => ({ runRef: 'run-1', stepRef: 's0', effect, step: {}, result, receipt: {} });
  it('writes the emitted record, typed and stamped, under the record-type rule; hands a payment effect to the base sink', async () => {
    const written: Array<[string, string, unknown]> = []; const base: unknown[] = []; const emitted: string[] = [];
    const sink = withDomainRecordEffects({ async discharge(x) { base.push(x.effect); } }, { recipient: ASKER, recordTypeOf: (c) => `venue.${c.split('#').pop()!.toLowerCase()}`, write: async (s, t, r) => { written.push([s, t, r]); return { ok: true }; }, onWritten: (c) => emitted.push(c) });
    await sink.discharge(e({ on: 'success', produces: `${C}SetupChecklist`, surface: ['record'] }, { records: [{ class: `${C}SetupChecklist`, record: { label: 'Playbook', setupOrder: 'first' } }], skill: { id: 'skill:venue/x', digest: 'sha256:aa' } }));
    expect(written).toHaveLength(1);
    expect(written[0]![0]).toBe(ASKER); expect(written[0]![1]).toBe('venue.setupchecklist');
    expect(written[0]![2]).toMatchObject({ type: 'ap.domain-record.v1', class: `${C}SetupChecklist`, runRef: 'run-1', skill: 'skill:venue/x', label: 'Playbook', setupOrder: 'first' });
    expect(emitted).toEqual([`${C}SetupChecklist`]);
    await sink.discharge(e({ on: 'success', produces: 'PaymentReceipt' }, {}));
    expect(base).toHaveLength(1);
  });
  it('a class the answer emitted no record for, or a write that failed, is a thrown (failed) effect naming the class', async () => {
    const sink = withDomainRecordEffects({ async discharge() {} }, { recipient: ASKER, recordTypeOf: () => 't', write: async () => ({ ok: false, error: 'vault 503' }) });
    await expect(sink.discharge(e({ produces: `${C}SetupChecklist` }, { records: [], recordError: 'the record block is not JSON' }))).rejects.toThrow('no SetupChecklist record was emitted with the answer (the record block is not JSON)');
    await expect(sink.discharge(e({ produces: `${C}SetupChecklist` }, { records: [{ class: `${C}SetupChecklist`, record: {} }] }))).rejects.toThrow('vault 503');
  });
});
