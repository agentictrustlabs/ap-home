-- Ring 0 spec 472. A permission a person gave an app before their account was deployed. The sealed record they signed is in
-- vault_objects (`private-agent:<ref>`); this row is what a statement can test beside the record it opens. One per person
-- and app. Stopped is stopped: only a new signed permission, with its own ref, opens the folder again.
CREATE TABLE IF NOT EXISTS app_permissions (
  owner_address TEXT NOT NULL,
  client_id     TEXT NOT NULL,
  ref           TEXT NOT NULL,
  app_key       TEXT NOT NULL,
  folder        TEXT NOT NULL,
  enrollment    TEXT NOT NULL,
  expires       INTEGER NOT NULL,
  stopped_at    INTEGER,
  minute        INTEGER NOT NULL DEFAULT 0,
  saves         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_address, client_id)
);
