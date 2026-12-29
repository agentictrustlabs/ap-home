import {
  privateRecordCommand,
  type PrivateRecord, type PrivateRecordCommand, type PrivateRecordKind, type PrivateRecordMeta,
} from '@ap-home/shared/private-agent';
import type { Hex } from 'viem';
import { requestPerson } from './person-request';

export const RECORD_CHANGE = 'ap:personal-records';
export const recordId = () => crypto.randomUUID();

async function send(agent: Hex, input: PrivateRecordCommand) {
  const cmd = privateRecordCommand.parse(input);
  const reply = await requestPerson(agent, { op: 'personal.record', command: cmd });
  if (!('op' in reply) || reply.op !== 'personal.record') throw Error('personal_record_mismatch');
  const answer = reply.result;
  if (answer.action === 'save' || answer.action === 'remove')
    window.dispatchEvent(new CustomEvent(RECORD_CHANGE, { detail: cmd.kind }));
  return answer;
}

export async function listRecords(agent: Hex, kind: PrivateRecordKind): Promise<PrivateRecordMeta[]> {
  const r = await send(agent, { action: 'list', kind });
  if (r.action !== 'list') throw Error('personal_record_mismatch');
  return r.records;
}
export async function getRecord(agent: Hex, kind: PrivateRecordKind, id: string): Promise<PrivateRecord> {
  const r = await send(agent, { action: 'get', kind, id });
  if (r.action !== 'get') throw Error('personal_record_mismatch');
  return r.record;
}
export async function saveRecord(agent: Hex, kind: PrivateRecordKind, record: PrivateRecord): Promise<PrivateRecord> {
  const r = await send(agent, { action: 'save', kind, record });
  if (r.action !== 'save') throw Error('personal_record_mismatch');
  return r.record;
}
export async function removeRecord(agent: Hex, kind: PrivateRecordKind, id: string, revision: number): Promise<void> {
  const r = await send(agent, { action: 'remove', kind, id, revision });
  if (r.action !== 'remove') throw Error('personal_record_mismatch');
}
