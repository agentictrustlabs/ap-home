// A user action may hand off an unencrypted file exclusively through the paired channel.
export function downloadMembershipFile(name: string, text: string) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export async function readWorkshopRequest(file: File, channel: string): Promise<string> {
  if (file.size > 16384) throw Error('size');
  const wire = await file.text();
  const envelope = JSON.parse(wire);
  if (typeof envelope?.request !== 'string') return wire;
  if (envelope.channelBinding !== channel || Object.keys(envelope).length !== 2) throw Error('wrong_channel');
  return envelope.request;
}
