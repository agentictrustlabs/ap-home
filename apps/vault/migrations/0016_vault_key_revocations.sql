-- A withdrawn vault-key authorization stays withdrawn (audit P1-3).
--
-- Revocation is keyed on what the owner SIGNED — the authorization's EIP-712 digest — never on a hash of its wire form,
-- which includes fields nobody signed (caveat `args`, the signature's encoding): an equivalent wire is the same
-- authorization. A row in `vault_key_revocations` is permanent; a binding whose `authorization_digest` appears there is
-- never served and never written again, whatever order a bind and a revoke land in (the bind's upsert and every live
-- read test the table in the same statement). `vault_key_revoke_nonces` makes each owner revoke proof single-use.
ALTER TABLE vault_key_bindings ADD COLUMN authorization_digest TEXT;

CREATE TABLE IF NOT EXISTS vault_key_revocations (
  auth_digest   TEXT PRIMARY KEY,   -- hashDelegation(authorization) — the signed content
  owner_address TEXT NOT NULL,
  server_id     TEXT NOT NULL,
  revoked_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS vault_key_revoke_nonces (
  nonce         TEXT PRIMARY KEY,
  owner_address TEXT NOT NULL,
  used_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
