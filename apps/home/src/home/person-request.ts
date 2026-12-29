import { addr } from '@ap-home/shared/private-agent';
import { checkedPersonReply, checkedPersonAskReply, personAskCommand, personCommand,
  type PersonCommand, type PersonReply, type PersonAskCommand, type PersonAskReply } from '@ap-home/shared/person-access';
import type { Hex } from 'viem';
import { PRIVATE_SIGN_IN, PRIVATE_SIGN_IN_HEADER } from '../lib/private-sign-in';

/** Same person A2A ingress as deployed Home. The cookie selects no other service or resource. */
export function requestPerson(agent: Hex, input: PersonAskCommand): Promise<PersonAskReply>;
export function requestPerson(agent: Hex, input: PersonCommand, signal?: AbortSignal): Promise<PersonReply>;
export async function requestPerson(agent: Hex, input: PersonAskCommand | PersonCommand, signal?: AbortSignal) {
  const principal = addr.parse(agent.toLowerCase());
  const cmd = input.op === 'person.ask' || input.op === 'person.confirm'
    ? personAskCommand.parse(input) : personCommand.parse(input);
  if (cmd.op.startsWith('ask.') || cmd.op.startsWith('enroll.')) throw Error('person_request_refused');
  const { op, ...body } = cmd;
  const response = await fetch(`/a2a/interactions/${principal}/${op}`, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'same-origin',
    headers: { 'content-type': 'application/json', [PRIVATE_SIGN_IN_HEADER]: PRIVATE_SIGN_IN, 'x-home-agent': principal },
    body: JSON.stringify(body), signal,
  });
  if (!response.ok) throw Error('person_request_refused');
  const raw = await response.json();
  const reply = cmd.op === 'person.ask' || cmd.op === 'person.confirm'
    ? checkedPersonAskReply(cmd, raw) : checkedPersonReply(cmd, raw);
  if (!reply) throw Error('person_reply_mismatch');
  return reply;
}
