-- Rename DSH-owned brochure tables from crm_brochure_* to dsh_brochure_*.
-- These are the same tables (no new tables, no data rewrite); the crm_ prefix
-- wrongly implied CRM ownership. Run once per existing D1 database BEFORE
-- deploying code that uses the dsh_ names. Use the guarded, environment-aware
-- db:upgrade:brochure-table-names operator documented in docs/OPERATIONS.md;
-- do not execute this file directly against the base local Wrangler config.
-- Fresh databases never run this: db/schema.sql already declares dsh_ names.
ALTER TABLE crm_brochure_reservations RENAME TO dsh_brochure_reservations;
ALTER TABLE crm_brochure_source_assets RENAME TO dsh_brochure_source_assets;
ALTER TABLE crm_brochure_files RENAME TO dsh_brochure_files;
ALTER TABLE crm_brochure_styles RENAME TO dsh_brochure_styles;
DROP INDEX IF EXISTS crm_brochure_reservations_job;
DROP INDEX IF EXISTS crm_brochure_reservations_due;
DROP INDEX IF EXISTS crm_brochure_source_job;
DROP INDEX IF EXISTS crm_brochure_files_job;
CREATE INDEX IF NOT EXISTS dsh_brochure_reservations_job ON dsh_brochure_reservations(agency_id,job_id);
CREATE INDEX IF NOT EXISTS dsh_brochure_reservations_due ON dsh_brochure_reservations(status,updated_at);
CREATE INDEX IF NOT EXISTS dsh_brochure_source_job ON dsh_brochure_source_assets(agency_id,job_id);
CREATE INDEX IF NOT EXISTS dsh_brochure_files_job ON dsh_brochure_files(agency_id,job_id);
-- The same release adds this index to the canonical DSH schema. Existing
-- databases need it before the deployer's exact-schema verification.
CREATE INDEX IF NOT EXISTS estate_jobs_extraction_revision ON estate_jobs(organisation_id,type,target_id,(CAST(json_extract(snapshot_json,'$.property.revision') AS INTEGER)));
