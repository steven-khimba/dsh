-- Production repair applied 2026-12-08 before the signing release. The column
-- is additive with a default, so existing memberships keep working.
-- D1 bookmark before applying:
-- 00000e25-00000000-0000513b-76c90e1481e2deb1f354e85c7a791032
-- Fresh installs obtain this column from db/schema.sql; the approved
-- model_usage_user_daily table is applied from
-- db/operations/add-model-usage-user-daily.sql.
ALTER TABLE memberships ADD COLUMN access_generation INTEGER NOT NULL DEFAULT 1 CHECK(access_generation > 0);
