CREATE TABLE estate_operation_receipts (
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(organisation_id,user_id,operation_id)
);
CREATE INDEX estate_operation_receipts_expiry ON estate_operation_receipts(created_at);
CREATE INDEX estate_jobs_target_updated ON estate_jobs(organisation_id,type,target_id,created_at DESC);
