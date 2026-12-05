import type { CalendarTiming } from './studio-calendar-timing.js';
import { calendarCapability, calendarWorkspace, studioLedgerKey, studioProfileKey } from './studio-calendar.js';
export { studioLedgerKey, studioProfileKey };
import { staffOperations, attendanceCapability, scopedAttendanceWrite } from "./studio-team.js";
import { subjectAnswer, type SubjectAskV1 } from "@agenticprimitives/a2a";

const studioPublicSkills = {
  "wanderwell.get.studio.provider":"Read the provider’s published page and schedule",
  "wanderwell.get.studio.availability":"Read available appointment times",
  "wanderwell.get.studio.partyavailability":"Check availability for a private event",
  "wanderwell.save.studio.reservation":"Reserve a published appointment",
  "wanderwell.reserve.studio.spots":"Reserve spots in a published class",
  "wanderwell.request.studio.party":"Request a private event",
  "wanderwell.get.studio.confirmation":"Read a booking using its private receipt",
  "wanderwell.cancel.studio.reservation":"Cancel a booking using its private receipt",
};
export const studioPublicOperations=new Set(Object.keys(studioPublicSkills));
export function studioSkillsFor(type:string|null|undefined,available:boolean) {
  return type==="org" && available?Object.entries(studioPublicSkills).map(([id,name])=>({id,name,description:name+". The business agent verifies each request.",tags:["studio"]})): [];
}
export const studioOwnerOperations = new Set([
  calendarCapability,
  "wanderwell.get.studio.desk",
  "wanderwell.apply.studio.examplebookings",
  "wanderwell.get.studio.closures",
  "wanderwell.cancel.studio.experience",
  "wanderwell.update.studio.booking",
  "wanderwell.update.studio.customer",
  "wanderwell.update.studio.teamaccess",
]);
export type StudioRole = "guest" | "steward" | "team";
export interface StudioOperation {
  org: string;
  person?: string;
  role: StudioRole;
  capability: string;
  args: Record<string, unknown>;
}
export interface StudioDecision {
  ok: boolean;
  error?: { code: string; message: string; status: number };
  result?: unknown;
  record?: Record<string, unknown>;
}
export interface StudioBinding {
  readClosures?(input: {
    org: string;
    record: unknown;
  }): Promise<{ version: number; closures: { event: string; at: string; affected: number }[] }>;
  canonicalRegister?(input: { org: string; record: unknown }): Promise<Record<string, unknown>>;
  checkProfile?(input: {
    org: string;
    previousText: string | null;
    profileText: string;
    record: unknown;
  }): Promise<StudioDecision>;
  execute(input: StudioOperation & { profileText: string; record: unknown }): Promise<StudioDecision>;
}
/** Both current checks are required before the addressed agent reads any custodian data. */
export async function verifiedStudioOwner(
  agent:string, ask:SubjectAskV1, kind:()=>Promise<string|null>|undefined,
  verify:(wire:unknown)=>Promise<boolean>|undefined,
):Promise<boolean> {
  const presented=ask.asker.presented;
  if (ask.request.args.business !== agent.toLowerCase() || presented?.length !== 1) return false;
  const [type,steward]=await Promise.all([kind(),verify(presented[0])?.catch(()=>false)]);
  return type === 'org' && steward === true;
}
export function ownerOperationAnswer(agent: string, ask: SubjectAskV1, row: Record<string, unknown>) {
  return {
    ok: true,
    subjectAnswer: subjectAnswer({
      agent: agent as `0x${string}`,
      inResponseTo: {
        operationId: ask.correlation.operationId,
        runRef: ask.correlation.runRef,
        stepRef: ask.correlation.stepRef,
      },
      outcome: "answer",
      said: "Studio operation completed.",
      result: row,
      run: { runRef: ask.correlation.runRef, receipts: [] },
    }),
    reply: {
      kind: "answer",
      text: "Studio operation completed.",
      results: [{ toolId: ask.request.capability, result: row }],
    },
  };
}
export async function businessOperation(
  input: StudioOperation,
  binding: StudioBinding | undefined,
  read: (key: string) => Promise<unknown>,
  write: (key: string, record: unknown) => Promise<void>,
  readCalendarRecords?: () => Promise<Response>,
  timing?: CalendarTiming,
) {
  const owner = input.org;
  const deny = (code: string, message: string, status: number) => ({
    owner,
    error: { code, message, status },
  });

  if (
    input.role === "steward"
      ? !studioOwnerOperations.has(input.capability)
      : input.role === "team"
        ? !staffOperations.has(input.capability)
        : !studioPublicOperations.has(input.capability)
  )
    return deny("forbidden", "This agent cannot perform that operation for this caller.", 403);
  if (input.capability === calendarCapability) return calendarWorkspace(input, binding, readCalendarRecords, timing);
  if (input.capability === "wanderwell.apply.studio.examplebookings" &&
      (input.args.business !== owner || input.args.confirmed !== true || !/^0x[0-9a-f]{40}$/i.test(input.person ?? "")))
    return deny("forbidden", "Confirm this import as the addressed business's custodian.", 403);
  // An empty register is authoritative and needs no cross-worker call. The full register is
  // decoded by the business runtime before returning any closure projection from a nonempty register.
  if (input.capability === "wanderwell.get.studio.closures") {
    if (input.args.business !== owner || Object.keys(input.args).length !== 1)
      return deny("invalid_input", "Choose this organization to read its schedule.", 400);
    const record = await read(studioLedgerKey);
    if (record == null) return { owner, result: { version: 0, closures: [], ...(binding ? {overview:{pending:0,events:{}}} : {bookingService:false}) } };
    if (!binding?.readClosures)
      return deny("studio_runtime_unavailable", "The business runtime cannot verify schedule closures.", 503);
    try {
      return { owner, result: await binding.readClosures({ org: owner, record }) };
    } catch {
      return deny(
        "business_record_invalid",
        "The business agent could not verify its cancelled experiences.",
        409,
      );
    }
  }
  if (!binding)
    return deny("studio_runtime_unavailable", "The business runtime has no Studio operations binding.", 503);
  // Both documents belong to the same organization under its existing writer lock.
  // Wait for both reads, including on failure, before releasing that lock.
  const [ledgerRead, profileRead] = await Promise.allSettled([read(studioLedgerKey), read(studioProfileKey)]);
  if (ledgerRead.status === "rejected") throw ledgerRead.reason;
  if (profileRead.status === "rejected") throw profileRead.reason;
  const record = ledgerRead.value;
  const profile = profileRead.value as { bytesB64?: string } | null;
  if (!profile?.bytesB64) return deny("provider_unpublished", "This business has no Studio page.", 404);
  const profileText = new TextDecoder().decode(
    Uint8Array.from(atob(profile.bytesB64), (ch) => ch.charCodeAt(0)),
  );
  const result = await binding.execute({ ...input, profileText, record });
  if (!result.ok) return { owner, error: result.error };
  if (result.record && input.capability.startsWith("wanderwell.get."))
    return deny("unexpected_write", "A lookup cannot change business records.", 409);
  if (result.record && input.role === "team") {
    const comparing =
      record && typeof record === "object" && !("@context" in record) && "@context" in result.record
        ? await binding.canonicalRegister?.({ org: owner, record })
        : record;
    if (
      input.capability !== attendanceCapability ||
      !scopedAttendanceWrite(comparing, result.record, input.person, input.args, profileText)
    )
      return deny(
        "invalid_team_write",
        "The business could not verify a change to this assigned visit.",
        409,
      );
  }
  if (result.record) {
    if (
      result.record["@id"] !== "did:pkh:eip155:34348:" + owner + "#studio-operations" ||
      result.record["@type"] !== "https://example.org/wanderwell/ontology#ProviderOperationsRecord" ||
      Number(result.record.version) !== Number((record as { version?: number } | null)?.version ?? 0) + 1
    )
      return deny("invalid_revision", "The business vault revision could not be verified.", 409);
    await write(studioLedgerKey, result.record);
    const back = await read(studioLedgerKey);
    if (canonical(back) !== canonical(result.record))
      return deny("unconfirmed_write", "Reload to verify the latest business vault revision.", 409);
  }
  return { owner, result: result.result };
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}

export async function checkBookedProfile(
  org: string,
  binding: StudioBinding | undefined,
  proposed: unknown,
  read: (key: string) => Promise<unknown>,
): Promise<void> {
  const record = await read(studioLedgerKey);
  const previous = await read(studioProfileKey);

  const text = (v: unknown) => {
    const body = (v as { bytesB64?: string } | null)?.bytesB64;
    if (!body) throw Error("The business agent could not read the Studio profile.");
    return new TextDecoder().decode(Uint8Array.from(atob(body), (ch) => ch.charCodeAt(0)));
  };
  const profileText = text(proposed);
  const previousText = previous == null ? null : text(previous);
  // Class scheduling and bookings share a lock, including the first scheduled class before
  // any guest has created the operational register. Ordinary profile saves keep their local path.
  const classCatalog = (source: string | null) =>
    source?.includes('"ww:ClassOffering"') || source?.includes('"ww:ClassSession"');
  // Also verify additions under the same lock as other Library writers. The product
  // checks the exact immutable existing rows for scoped additive imports.
  const itemRefs=(value:string|null)=>new Set(value?.match(/"item:[a-f0-9-]{36}"/g) ?? []);
  const oldRefs=itemRefs(previousText);
  const addsPlanRows=!!binding?.checkProfile && [...itemRefs(profileText)].some(id=>!oldRefs.has(id));
  if (
    record == null && !addsPlanRows &&
    !classCatalog(profileText) &&
    !classCatalog(previousText) &&
    (!previousText || !profileText.includes("Cancelled"))
  )
    return;
  if (!binding?.checkProfile)
    throw Error("The business agent cannot verify this schedule against existing bookings.");
  const result = await binding.checkProfile({
    org,
    profileText,
    previousText,
    record,
  });
  if (!result.ok) throw Error(result.error?.message ?? "The proposed change conflicts with a booking.");
}
