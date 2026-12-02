-- A group roster belongs to its owner (audit H-11 / P1-home-vault-2).
--
-- 0014 keyed a roster row by (group_id, member) alone: any principal could add itself to any group id, and
-- `INSERT OR REPLACE` let it re-own another owner's rows. A group is now (owner, group_id): each owner writes only its
-- own roster, and a group grant names the owner whose roster it trusts (`entitlements_issued.actor =
-- 'group:<owner>:<group_id>'`), so the resolver matches a member only where THAT owner enrolled it.
CREATE TABLE entitlement_groups_owned (
  owner      TEXT NOT NULL,
  group_id   TEXT NOT NULL,
  member     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner, group_id, member)
);
INSERT OR IGNORE INTO entitlement_groups_owned (owner, group_id, member, created_at)
  SELECT owner, group_id, member, created_at FROM entitlement_groups;
DROP TABLE entitlement_groups;
ALTER TABLE entitlement_groups_owned RENAME TO entitlement_groups;

-- Resolver lookup: which (owner, group) rosters is a reading actor in?
CREATE INDEX IF NOT EXISTS idx_group_by_member ON entitlement_groups (member);
