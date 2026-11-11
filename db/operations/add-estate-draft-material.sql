CREATE TABLE estate_draft_material (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  property_id TEXT REFERENCES estate_properties(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('photo','floor_plan','ber','particulars','other')),
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  bytes INTEGER NOT NULL CHECK(bytes>0),
  digest TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  delete_requested_at INTEGER,
  UNIQUE(organisation_id,user_id,operation_id)
);
CREATE INDEX estate_draft_material_owner ON estate_draft_material(organisation_id,user_id,created_at);
CREATE INDEX estate_draft_material_expiry ON estate_draft_material(created_at);
CREATE TRIGGER estate_draft_material_cleanup BEFORE DELETE ON estate_draft_material
WHEN OLD.property_id IS NULL
BEGIN
  INSERT OR IGNORE INTO estate_storage_deletions(storage_key,organisation_id,bytes,created_at)
  SELECT OLD.storage_key,OLD.organisation_id,OLD.bytes,unixepoch()
  WHERE EXISTS(SELECT 1 FROM organisations WHERE id=OLD.organisation_id);
END;
