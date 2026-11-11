CREATE TABLE IF NOT EXISTS office_drafts (
  organisation_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL,
  resource_id TEXT,
  base_revision TEXT NOT NULL,
  revision TEXT NOT NULL,
  data_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (organisation_id, user_id, id),
  FOREIGN KEY (organisation_id, user_id) REFERENCES memberships(organisation_id, user_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS office_drafts_expiry ON office_drafts(updated_at);

CREATE TRIGGER IF NOT EXISTS office_drafts_membership_revoked
AFTER UPDATE OF status ON memberships
WHEN NEW.status <> 'active'
BEGIN
  DELETE FROM office_drafts WHERE organisation_id=NEW.organisation_id AND user_id=NEW.user_id;
END;

CREATE TRIGGER IF NOT EXISTS office_drafts_brand_role_removed
AFTER UPDATE OF role ON memberships
WHEN NEW.role NOT IN ('owner', 'admin')
BEGIN
  DELETE FROM office_drafts WHERE organisation_id=NEW.organisation_id AND user_id=NEW.user_id AND kind='brand';
END;

CREATE TRIGGER IF NOT EXISTS office_drafts_property_deleted
AFTER DELETE ON estate_properties
BEGIN
  DELETE FROM office_drafts WHERE organisation_id=OLD.organisation_id AND resource_id=OLD.id
    AND kind IN ('property-details', 'property-facts', 'property-assistant', 'marketing', 'transcript');
END;

CREATE TRIGGER IF NOT EXISTS office_drafts_brand_deleted
AFTER DELETE ON estate_brand_versions
BEGIN
  DELETE FROM office_drafts WHERE organisation_id=OLD.organisation_id AND resource_id=OLD.id AND kind='brand';
END;

CREATE TRIGGER IF NOT EXISTS office_drafts_workspace_deleted
AFTER UPDATE OF deleted_at ON workspaces
WHEN NEW.deleted_at IS NOT NULL
BEGIN
  DELETE FROM office_drafts WHERE organisation_id=NEW.organisation_id AND user_id=NEW.user_id AND kind IN ('chat', 'schedule');
END;
