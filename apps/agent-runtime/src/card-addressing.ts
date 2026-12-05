import { sha256Digest } from '@agenticprimitives/agent-profile/a2a';

/** An unsigned projection for routing. The complete, possibly signed representation stays at the canonical URL. */
export function addressingOf(card: unknown) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) return null;
  const { agentName, agentAddress, chainId, supportedInterfaces } = card as Record<string, unknown>;
  if (
    typeof agentName !== 'string' ||
    !agentName ||
    typeof agentAddress !== 'string' ||
    !/^0x[0-9a-f]{40}$/i.test(agentAddress) ||
    !(
      (typeof chainId === 'number' && Number.isSafeInteger(chainId) && chainId > 0) ||
      (typeof chainId === 'string' && /^[1-9][0-9]*$/.test(chainId))
    ) ||
    !Array.isArray(supportedInterfaces) ||
    !supportedInterfaces.length ||
    !supportedInterfaces.every(
      (row) =>
        row && typeof row === 'object' && typeof row.url === 'string' && typeof row.protocolBinding === 'string',
    )
  )
    return null;
  return { agentName, agentAddress, chainId, supportedInterfaces };
}

export function releasedAddressing(bytes: string, digest: string) {
  // This projection drops the signed bytes, so check their exact published digest before projecting.
  if (sha256Digest(new TextEncoder().encode(bytes)) !== digest) return null;
  try {
    return addressingOf(JSON.parse(bytes));
  } catch {
    return null;
  }
}
