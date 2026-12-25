// The prover sends only a scoped presentation request and the two public
// delegation wires. Holder credentials and disclosures stay in the prover.
export function deviceRelease({ origin, token, tenantId, chainId, send = fetch }, { holder, device, actor, standing, mandate, statement }) {
  if (typeof origin !== 'string' || !origin.startsWith('https://') || new URL(origin).origin !== origin ||
      typeof token !== 'string' || !/^[\w-]{43,256}$/.test(token) || !tenantId || device.tenantId !== tenantId ||
      !Number.isSafeInteger(chainId) || chainId < 1 || Number(standing.chainId) !== chainId) throw Error('release_unconfigured');
  return {
    async sign(bytes) {
      try {
        const challenge = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        const request = {
          kind: 'presentation', holder: holder.toLowerCase(), keyId: device.keyId, actor,
          parent: standing.wire, mandate, statement, challenge,
        };
        const response = await send(origin + '/v1/credential-evidence', {
          method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(25_000),
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({ chainId, tenantId, request }),
        });
        if (response.status !== 200 || response.redirected) throw Error();
        const { signature } = await response.json();
        if (typeof signature !== 'string' || !/^[\w-]{86}$/.test(signature)) throw Error();
        const raw = Buffer.from(signature, 'base64url');
        if (raw.toString('base64url') !== signature) throw Error();
        return Uint8Array.from(raw);
      } catch { throw Error('presentation_release_refused'); }
    },
  };
}
