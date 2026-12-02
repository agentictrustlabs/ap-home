-- Pre-reset vault-key bindings, honoured until their owners re-bind (spec 448, second live defect).
--
-- A vault-key authorization signed under a previous contract generation no longer verifies against the estate's
-- current DelegationManager. Where the estate declares LEGACY_VAULT_KEY_BINDINGS = "allow-until-rebind", such a
-- binding is still served when it verifies, now, against a declared previous manager (src/vault-key.ts). Every such use
-- is counted here so the number still waiting for a re-bind is visible: one row per owner, no content, only counts.
-- A re-bind replaces the binding; its row here stays as history (`last_used_at` stops moving).
CREATE TABLE IF NOT EXISTS vault_key_legacy_uses (
  owner_address  TEXT NOT NULL,
  server_id      TEXT NOT NULL,
  legacy_manager TEXT NOT NULL,     -- the previous-generation DelegationManager the authorization verified under
  uses           INTEGER NOT NULL DEFAULT 0,
  first_used_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (owner_address, server_id)
);
