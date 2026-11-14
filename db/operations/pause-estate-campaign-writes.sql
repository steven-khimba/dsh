-- Install as one D1 batch before disabling Estate agencies. These database
-- guards close races from requests or alarms that began before the UI/runtime
-- gate became visible.
CREATE TRIGGER estate_campaigns_migration_pause_insert BEFORE INSERT ON estate_campaigns
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;
CREATE TRIGGER estate_campaigns_migration_pause_update BEFORE UPDATE ON estate_campaigns
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;
CREATE TRIGGER estate_campaigns_migration_pause_delete BEFORE DELETE ON estate_campaigns
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;

CREATE TRIGGER estate_campaign_files_migration_pause_insert BEFORE INSERT ON estate_campaign_files
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;
CREATE TRIGGER estate_campaign_files_migration_pause_update BEFORE UPDATE ON estate_campaign_files
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;
CREATE TRIGGER estate_campaign_files_migration_pause_delete BEFORE DELETE ON estate_campaign_files
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;

CREATE TRIGGER estate_campaign_approvals_migration_pause_insert BEFORE INSERT ON estate_campaign_approvals
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;
CREATE TRIGGER estate_campaign_approvals_migration_pause_update BEFORE UPDATE ON estate_campaign_approvals
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;
CREATE TRIGGER estate_campaign_approvals_migration_pause_delete BEFORE DELETE ON estate_campaign_approvals
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;
