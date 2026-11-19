-- Install as one D1 batch before the website page site-scope rebuild. These
-- database guards close races from signed-in requests that began before the
-- Worker maintenance gate became visible.
CREATE TRIGGER estate_website_pages_migration_pause_insert BEFORE INSERT ON estate_website_pages
BEGIN SELECT RAISE(ABORT,'Estate website page migration in progress'); END;
CREATE TRIGGER estate_website_pages_migration_pause_update BEFORE UPDATE ON estate_website_pages
BEGIN SELECT RAISE(ABORT,'Estate website page migration in progress'); END;
CREATE TRIGGER estate_website_pages_migration_pause_delete BEFORE DELETE ON estate_website_pages
BEGIN SELECT RAISE(ABORT,'Estate website page migration in progress'); END;

CREATE TRIGGER estate_website_page_versions_migration_pause_insert BEFORE INSERT ON estate_website_page_versions
BEGIN SELECT RAISE(ABORT,'Estate website page migration in progress'); END;
CREATE TRIGGER estate_website_page_versions_migration_pause_update BEFORE UPDATE ON estate_website_page_versions
BEGIN SELECT RAISE(ABORT,'Estate website page migration in progress'); END;
CREATE TRIGGER estate_website_page_versions_migration_pause_delete BEFORE DELETE ON estate_website_page_versions
BEGIN SELECT RAISE(ABORT,'Estate website page migration in progress'); END;
