import { p256JwkThumbprint } from '@agenticprimitives/key-custody';
import { evidenceCaller, type EvidenceEnv } from './evidence/client.js';
import { DEVICE_KEY_PREFIX, type DeviceKeyRecordV1 } from './reader-pass.js';

type GateEnv = EvidenceEnv & {
  PROVER?: unknown; PROVER_SECRET?: string; AKCS_HOLDER_TOKEN?: string;
  AKCS_ISSUER_TOKEN?: string; AKCS_TOKEN?: string;
};
export function readerPurchaseGate(env: GateEnv) {
  const caller = evidenceCaller(env, 'holder');
  const token = env.AKCS_HOLDER_TOKEN?.trim();
  if (!caller || !env.PROVER || !env.PROVER_SECRET?.trim() || !token ||
      [env.AKCS_ISSUER_TOKEN, env.AKCS_TOKEN].some(other => token === other?.trim())) return null;
  const { url, tenantId, chainId } = caller;
  return async (device: { holder: string; actor: string; keyId: string }) => {
    try {
      const response = await fetch(url + '/v1/credential-evidence', {
        method: 'POST', credentials: 'omit', redirect: 'manual', signal: AbortSignal.timeout(5_000),
        headers: { authorization: 'Bearer ' + caller.token, 'content-type': 'application/json' },
        body: JSON.stringify({ tenantId, chainId, request: { kind: 'reader-purchase', ...device } }),
      });
      return response.status === 200 && !response.redirected && (await response.json() as { reserved?: unknown }).reserved === true;
    } catch { return false; }
  };
}

type Device = { thumbprint: string; keyId: string; publicJwk: DeviceKeyRecordV1['publicJwk'] };
type Pending = { type: 'ap.reader-device.v1'; thumbprint: string; validUntil?: number };

/** The holder keeps a reference to the same device through enrollment,
 * settlement and reconciliation. Only a completed, expired pass renews.
 * The authority handles concurrent attempts atomically before any payment. */
export async function prepareReaderPurchase(ports: {
  issuer: string;
  today: number;
  holderCfg: { tenantId: string; baseUrl: string };
  create(): Promise<Device>;
  read(recordType: string): Promise<{ ok: boolean; data: unknown }>;
  write(recordType: string, value: Pending): Promise<{ ok: boolean }>;
}) {
  const pointer = DEVICE_KEY_PREFIX + 'reader:' + ports.issuer.toLowerCase();
  const current = await ports.read(pointer);
  const denied = { ok: false as const, error: 'reader_device_unavailable' };
  if (!current.ok) return denied;
  const record = current.data as Pending | null;
  if (record !== null && (record?.type !== 'ap.reader-device.v1' ||
      typeof record.thumbprint !== 'string' || !/^[\w-]{43}$/.test(record.thumbprint) ||
      (record.validUntil !== undefined && (!Number.isSafeInteger(record.validUntil) || record.validUntil < 1)))) return denied;
  let device: Device;
  if (record && record.validUntil === undefined) {
    const result = await ports.read(DEVICE_KEY_PREFIX + record.thumbprint);
    const entry = result.data as DeviceKeyRecordV1 | null;
    if (!result.ok || entry?.type !== 'ap.device-key.v1' || entry.thumbprint !== record.thumbprint ||
        entry.managed?.backend !== 'akcs' || entry.managed.tenantId !== ports.holderCfg.tenantId ||
        entry.managed.baseUrl !== ports.holderCfg.baseUrl || !entry.managed.keyId ||
        !entry.publicJwk || p256JwkThumbprint(entry.publicJwk) !== record.thumbprint) return denied;
    device = { thumbprint: entry.thumbprint, keyId: entry.managed.keyId, publicJwk: entry.publicJwk };
  } else {
    if (record && record.validUntil! >= ports.today) return { ok: false as const, error: 'reader_pass_already_active' };
    device = await ports.create();
    if (!(await ports.write(pointer, { type: 'ap.reader-device.v1', thumbprint: device.thumbprint })).ok) return denied;
  }
  const completed = (validUntil: number) =>
    ports.write(pointer, { type: 'ap.reader-device.v1', thumbprint: device.thumbprint, validUntil });
  return { ok: true as const, device, completed };
}
