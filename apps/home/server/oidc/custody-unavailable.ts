// D-P0-1. A failed resolution must never turn a known custody login into
// a weaker session. A missing map can also coincide with lost broker records.
export function custodyUnavailable(reason: string, known: boolean) {
  if (reason === 'custody_root_changed') {
    return { status: 409, body: { error: 'custody_root_changed',
      detail: 'The stored account does not match the custody service. Ask the operator to verify account continuity.' } };
  }
  if (known || reason === 'resolve_failed' || reason === 'production_key_configuration_incomplete') {
    return { status: 503, body: { error: 'custody_unavailable',
      detail: 'Account continuity could not be verified. Ask the operator to check the approved enrollment.' } };
  }
  return null;
}
