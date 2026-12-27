// Reads an issuer's public status lists the way a stranger would, and says what is wrong with them.
// No secrets and no packages: fetch and WebCrypto only.
//
// Lists are valid for 48 hours and published hourly. If publication stops, every credential keeps
// verifying until the last list expires, and then all of them fail at once. This gives warning first.

const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

/** Where a did:web document lives. */
export function didDocumentUrl(did) {
  const parts = did.split(':');
  if (parts[0] !== 'did' || parts[1] !== 'web' || !parts[2]) throw new Error('not_did_web');
  const [host, ...path] = parts.slice(2).map(decodeURIComponent);
  return `https://${host}/${path.length ? path.join('/') : '.well-known'}/did.json`;
}

/** Check one list. Returns `{ url, problem, ageMinutes, hoursLeft }`; `problem` is null when it is good. */
export async function checkStatusList({ url, issuer, purpose, maxAgeMinutes, minHoursLeft, now = Date.now(), get = fetch }) {
  const out = { url, problem: null, ageMinutes: null, hoursLeft: null };
  const bad = (problem) => ({ ...out, problem });
  const read = async (target) => {
    const response = await get(target, { signal: AbortSignal.timeout(15_000), redirect: 'error' });
    if (!response.ok) throw new Error(`http_${response.status}`);
    return response.text();
  };
  let jwt, document;
  try {
    [jwt, document] = await Promise.all([read(url), read(didDocumentUrl(issuer)).then(JSON.parse)]);
  } catch (error) {
    return bad(`unreadable: ${error.message}`);
  }
  try {
    const parts = jwt.trim().split('.');
    if (parts.length !== 3) return bad('not_a_jwt');
    const header = decode(parts[0]);
    const list = decode(parts[1]);
    if (header.alg !== 'ES256') return bad('wrong_algorithm');
    if (document.id !== issuer || list.issuer !== issuer) return bad('wrong_issuer');
    const method = document.verificationMethod?.find((entry) => entry.id === header.kid);
    const allowed = document.assertionMethod?.some((entry) => (entry.id ?? entry) === header.kid);
    if (!method || !allowed) return bad('key_not_listed');
    const key = await crypto.subtle.importKey('jwk', { ...method.publicKeyJwk, key_ops: undefined, use: undefined },
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const good = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key,
      Buffer.from(parts[2], 'base64url'), Buffer.from(`${parts[0]}.${parts[1]}`));
    if (!good) return bad('bad_signature');
    if (list.id !== url || list.credentialSubject?.statusPurpose !== purpose) return bad('wrong_list');
    const from = Date.parse(list.validFrom);
    const until = Date.parse(list.validUntil);
    if (!Number.isFinite(from) || !Number.isFinite(until)) return bad('no_dates');
    out.ageMinutes = Math.round((now - from) / 60_000);
    out.hoursLeft = Math.round((until - now) / 360_000) / 10;
    if (until <= now) return bad('expired');
    if (from > now + 60_000) return bad('dated_in_the_future');
    if (out.hoursLeft < minHoursLeft) return bad('expires_soon');
    if (out.ageMinutes > maxAgeMinutes) return bad('publication_stopped');
    return out;
  } catch (error) {
    return bad(`malformed: ${error.message}`);
  }
}
