// spec 341 §2.3 — the Card must advertise what the runtime MOUNTS.
//
// The defect this closes: every bound agent served `skills: []`, because the Card carried only the
// agent's self-asserted `atl:skills` label and almost nobody sets it — while `makeMessagingSkills`
// mounted three handlers on every agent's task runtime. So the entire messaging rail was
// undiscoverable, and §2's exit criterion (*a third-party agent, reading only the public Card, can
// invoke `messaging.deliver`*) was unreachable for every agent on the deployment.
//
// THE TEST THAT MATTERS IS THE COUPLING ONE. A test that restates the three ids would pass forever
// while the runtime mounted a fourth, or dropped one — which is the failure mode of an advertisement:
// it does not break, it just stops being true.

import { describe, it, expect } from 'vitest';
import { MOUNTED_PEER_SKILLS, withMountedSkills, buildA2aAgentCard, type A2aSkill } from '../src/host-context.js';
import { makeMessagingSkills, makeOrgApplySkill } from '../src/messaging-skills.js';
import { PUBLIC_LANE_SKILLS, publicLaneSkillOf } from '../src/standard-a2a.js';
import { makeLibraryGrantedReadSkill } from '../src/library-tools.js';
import { CHURCH_DESCRIBE, CHURCH_DESCRIBE_SKILL } from '../src/church-describe.js';

import {studioPublicOperations,studioSkillsFor} from '../src/studio-operations.js';
const RECIPIENT = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
// EVERY factory the runtime mounts peer-callable skills from, not just one. The first version listed
// `makeMessagingSkills` alone, so it passed happily when `org.apply` was mounted from a DIFFERENT
// factory and left off the Card — the exact drift this test exists to prevent, reproduced by the test
// itself. A coupling check that couples to one source is an advertisement for the others.
// Spec 412 — the PUBLIC LANE is the second mount source: the standard surface answers these two for a caller
// with no credential, so they are mounted facts exactly as the runtime's handlers are.
const mountedIds = [
  ...makeMessagingSkills(RECIPIENT, async () => undefined).map((h) => h.skill),
  makeOrgApplySkill(RECIPIENT, async () => undefined).skill,
  // Slice S2 — the granted Library read, mounted on every agent's task runtime beside the messaging skills.
  makeLibraryGrantedReadSkill(RECIPIENT, () => ({ readSubjectRecord: async () => null })).skill,
  // Spec 203 §2 — `church.describe` rides the public lane for every agent but is ANSWERED only by a church, so it is
  // advertised on a church's card alone (liveCardFor), never among the unconditional ones.
  ...[...PUBLIC_LANE_SKILLS].filter((id) => id !== CHURCH_DESCRIBE && !studioPublicOperations.has(id)),
].sort();

describe('the Card and the runtime cannot drift', () => {
  it('advertises EXACTLY the skills the runtime mounts', () => {
    // Both directions. Missing one makes the rail undiscoverable — the bug being fixed. Advertising
    // one that is not mounted is worse: a peer builds against it, sends, and gets a rejection that
    // reads like an authorization problem and is not one.
    expect(MOUNTED_PEER_SKILLS.map((s) => s.id).sort()).toEqual(mountedIds);
  });

  it('church.describe is on the lane but not on every card', () => {
    expect(PUBLIC_LANE_SKILLS.has(CHURCH_DESCRIBE)).toBe(true);
    expect(MOUNTED_PEER_SKILLS.some((s) => s.id === CHURCH_DESCRIBE)).toBe(false);
    expect(CHURCH_DESCRIBE_SKILL).toMatchObject({ id: CHURCH_DESCRIBE, name: expect.any(String), description: expect.stringMatching(/church\.describe\/1/) });
  });

  it('gives every advertised skill a name and a description', () => {
    // The id alone tells a peer what to type, not what it does or what it costs them to be refused.
    for (const s of MOUNTED_PEER_SKILLS) {
      expect(s.name, s.id).toBeTruthy();
      expect(String(s.description ?? ''), s.id).not.toHaveLength(0);
    }
  });

  it('says a card entry grants nothing', () => {
    // ADR-0041 on the wire, not only in a comment: a peer reading this must not conclude that
    // discovering a skill is being permitted to call it.
    const blob = JSON.stringify(MOUNTED_PEER_SKILLS).toLowerCase();
    expect(blob).toMatch(/never authority|grants nothing|requires a delegation|is not acceptance/);
  });
});

describe('merging with the agent’s own labels', () => {
  it('keeps self-asserted skills and adds the mounted ones', () => {
    const own: A2aSkill[] = [{ id: 'grant-writing', name: 'Grant writing', tags: ['skill'] }];
    const merged = withMountedSkills(own);
    expect(merged.map((s) => s.id)).toContain('grant-writing');
    expect(merged.map((s) => s.id)).toContain('messaging.deliver');
  });

  it('lets the agent’s OWN description win a collision', () => {
    // An agent that describes its own `messaging.deliver` knows more about it than this generic
    // entry does, and a merge that overwrote it would silently replace specific truth with generic.
    const own: A2aSkill[] = [{ id: 'messaging.deliver', name: 'My bespoke delivery', tags: ['x'] }];
    const merged = withMountedSkills(own);
    expect(merged.filter((s) => s.id === 'messaging.deliver')).toHaveLength(1);
    expect(merged.find((s) => s.id === 'messaging.deliver')?.name).toBe('My bespoke delivery');
  });

  it('is idempotent — merging twice advertises nothing twice', () => {
    expect(withMountedSkills(withMountedSkills([]))).toEqual(withMountedSkills([]));
  });
});

describe('the card carries them through', () => {
  const ctx = {
    publicOrigin: 'https://alice.impact-agent.io',
    label: 'alice',
    name: 'alice.me',
    agent: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  } as never;

  it('serves the mounted skills on a BOUND agent’s card', () => {
    const card = buildA2aAgentCard(ctx, 84532, withMountedSkills([]));
    expect((card.skills as A2aSkill[]).map((s) => s.id)).toEqual(MOUNTED_PEER_SKILLS.map((s) => s.id));
  });

  it('still declares the authority extension alongside them', () => {
    // Skills without an authority declaration is the half-fix: a peer learns what exists and nothing
    // about how to become allowed to call it (§2.1).
    const card = buildA2aAgentCard(ctx, 84532, withMountedSkills([]));
    const ext = (card.capabilities as { extensions?: { uri: string }[] }).extensions ?? [];
    expect(ext.some((e) => e.uri.includes('/authority/'))).toBe(true);
  });

  it('the public lane admits exactly the two shelf skills, by data part, and nothing by text', () => {
    expect(publicLaneSkillOf({ parts: [{ data: { skill: 'library.public.read', id: 'w1' } }] })).toEqual({ skill: 'library.public.read', args: { id: 'w1' } });
    expect(publicLaneSkillOf({ parts: [{ text: 'library.public.list' }] })).toBeNull();
    expect(publicLaneSkillOf({ parts: [{ data: { skill: 'library.file.read', id: 'w1' } }] })).toBeNull();
  });
});

it('advertises all public Studio skills only on organizations with a Studio runtime',()=>{
  expect(studioSkillsFor("org",true).map(s=>s.id).sort()).toEqual([...PUBLIC_LANE_SKILLS].filter(id=>id.startsWith("wanderwell.")).sort());
  expect(studioSkillsFor("person",true)).toEqual([]);expect(studioSkillsFor(null,true)).toEqual([]);expect(studioSkillsFor("org",false)).toEqual([]);
});

it('starts independent cold discovery reads together and preserves exactly the serial card bytes',async()=>{
  const {readLiveCardSkills}=await import('../src/live-card-skills');
  const {skillsFromLabels,withRecordMountedSkills}=await import('../src/host-context');
  const {promise:labels,resolve:finishLabels}=Promise.withResolvers<string>();
  const {promise:kind,resolve:finishType}=Promise.withResolvers<string|null>();
  const {promise:playbook,resolve:finishPlaybook}=Promise.withResolvers<{capabilityIds:Set<string>}>();
  const reads:string[]=[];
  const result=readLiveCardSkills(true,{
    labels:()=>{reads.push('labels');return labels;},
    kind:()=>{reads.push('kind');return kind;},
    playbook:()=>{reads.push('playbook');return playbook;},
  });
  expect(reads).toEqual(['labels','kind','playbook']);
  const assigned={capabilityIds:new Set(['peoplegroup.details','peoplegroup.alphabetical'])};
  const own='messaging.deliver,wanderwell.get.studio.provider';
  finishPlaybook(assigned);finishType('org');finishLabels(own);
  const serial=withMountedSkills(skillsFromLabels(own));
  serial.push(...studioSkillsFor('org',true).filter(skill=>!serial.some(prior=>prior.id===skill.id)));
  expect(JSON.stringify(await result)).toBe(JSON.stringify(withRecordMountedSkills(serial,assigned)));
});

it('keeps unaffirmed types off the public card, preserves church descriptions, and propagates playbook errors',async()=>{
  const {readLiveCardSkills}=await import('../src/live-card-skills');
  const read=(labels:string,kind:string|null,studio:boolean)=>{
    let kindReads=0;
    const result=readLiveCardSkills(studio,{labels:async()=>labels,kind:async()=>{kindReads++;return kind},playbook:async()=>null});
    return {result,kindReads:()=>kindReads};
  };
  const legacy=read('church.describe','church',false);
  expect((await legacy.result).filter(s=>s.id===CHURCH_DESCRIBE)).toHaveLength(1);
  expect(legacy.kindReads()).toBe(0);
  expect(await read('',null,true).result).toEqual(withMountedSkills([]));
  expect(await read('','church',true).result).toEqual([...withMountedSkills([]),CHURCH_DESCRIBE_SKILL]);
  await expect(readLiveCardSkills(true,{labels:async()=>'',kind:async()=>null,playbook:async()=>{throw Error('invalid verified playbook')}})).rejects.toThrow('invalid verified playbook');
});
