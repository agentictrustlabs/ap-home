'use client';
// Reverse-resolve an agent address → its primary name, via /connect/reverse-name
// (a single on-chain reverseResolveString read server-side). Cached + de-duped per
// address so a page full of AddressChips makes at most one request each.
//
// USE THIS ANYWHERE A NAME IS A KEY. An agent's row in the managed-agent list carries a DISPLAY LABEL —
// for a workspace that is a human phrase ("Northern Colorado Field"), not something the naming service
// can resolve. Feeding a label to `namehash` produces a node nobody registered, every record reads back
// empty, and the screen reports a registered agent as unregistered (seen 2026-08-31 on Naming, and the
// same shape in the treasury host bindings and the card's endpoint write). The address is the identity
// (ADR-0010); the registered name is what the chain says resolves to it.
import { useEffect, useState } from 'react';
import type { Address } from '@agenticprimitives/types';

const cache = new Map<string, { name: string; expires: number }>();
const inflight = new Map<string, Promise<string | null>>();
const nameTtlMs = 60_000;

export async function reverseAgentName(address: Address): Promise<string | null> {
  const key = address.toLowerCase();
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) return cached.name;
  const existing = inflight.get(key);
  if (existing) return existing;
  const p = (async () => {
    try {
      const r = await fetch(`/connect/reverse-name?address=${key}`, { cache: 'no-store' });
      if (!r.ok) return null;
      const b = await r.json();
      // An agent can publish its first name while Home is open. Retry misses and
      // failures on the next lookup; a previously registered name can change too.
      if (typeof b.name !== 'string' || !b.name) return null;
      cache.set(key, { name: b.name, expires: Date.now() + nameTtlMs });
      return b.name;
    } catch {
      return null;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

/** The REGISTERED name for an address — `null` while loading and when nothing resolves to it.
 *  `loaded` separates "no name" from "not yet asked", which callers must not conflate. */
export function useRegisteredName(address: Address | null | undefined): { name: string | null; loaded: boolean } {
  const key = address?.toLowerCase() as Address | undefined;
  const [result, setResult] = useState<{ key: Address; name: string | null } | null>(null);
  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    const refresh = async () => {
      const name = await reverseAgentName(key);
      if (!cancelled) setResult({ key, name });
    };
    void refresh();
    window.addEventListener('focus', refresh);
    return () => { cancelled = true; window.removeEventListener('focus', refresh); };
  }, [key]);
  if (!key || key !== result?.key) return { name: null, loaded: !key };
  return { name: result.name, loaded: true };
}
