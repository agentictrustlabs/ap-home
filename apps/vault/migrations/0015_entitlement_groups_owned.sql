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

-- LEGACY GROUP GRANTS ARE RETIRED, NOT RE-KEYED (audit H-11). Every `group:` grant that exists when this migration runs
-- was written under 0014's keying (`group:<group_id>`, an id the issuer chose freely). The new keying
-- (`group:<owner>:<group_id>`) shares the prefix, so an old id shaped like `<0x owner>:<id>` is already a new key and
-- would start matching the roster that owner keeps from now on — a grant nobody issued against that roster. There is
-- no owner to re-key an old grant to (0014 did not record which roster it trusted), so it is revoked; the issuer
-- re-issues it naming `subjectGroupOwner`. Direct (member-SA) grants are untouched.
UPDATE entitlements_issued SET status = 'revoked' WHERE actor LIKE 'group:%' AND status = 'granted';
