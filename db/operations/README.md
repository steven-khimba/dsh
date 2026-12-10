# db/operations — one-shot and additive SQL operations

`db/schema.sql` is the only canonical schema source for fresh installs.
Files here fall into three groups; do not edit an applied file's contents,
add a new file instead.

## Applied — canonical in `db/schema.sql` (archive candidates)

These were applied to every known environment and their definitions now live
in `db/schema.sql`. Keep until all environments are verified current, then
delete together with their upgrade scripts and tests:

- `add-ios-ai-consent.sql` — columns at `schema.sql` (`user_preferences` AI consent)
- `add-ios-device-sessions.sql` — columns canonical in `sessions`
- `add-model-usage-user-daily.sql` — table canonical in `schema.sql`
- `upgrade-memberships-access-generation.sql` — applied 2026-12-08; executed by
  inline ALTER in `scripts/upgrade-membership-access-generation.mjs`, not by
  this file (kept for the record)

## Executed by scripts (source of truth is the script)

- `upgrade-dsh-brochure-table-names.sql`, `upgrade-estate-campaign-version-scope.sql`,
  `upgrade-estate-website-page-site-scope.sql`, `add-estate-query-indexes.sql` —
  companion SQL read by the same-named `scripts/upgrade-*.mjs` operations. Run
  the scripts (they enforce state checks, bookmarks and verification), not
  these files directly.
- `upgrade-login-identities-ios.sql` — one-shot batch executed directly once
  (see its header); canonical schema now lives in `db/schema.sql`.

## Operational (apply by hand, idempotent)

- `pause-*/resume-*.sql` — write guards installed around campaign/website
  rebuilds; see `docs/OPERATIONS.md`.
- `merge-workspace-tickets-into-sessions.sql` — one-shot merge of the retired
  `workspace_tickets` table into `workspace_sessions` (`kind='ticket'` rows);
  apply once as one D1 batch per existing database before deploying the merged
  code.
- `add-eircode-address-cache.sql`, `add-estate-website-media.sql`,
  `add-estate-website-pages.sql`, `add-maintenance-indexes.sql` — additive
  objects for existing databases; canonical definitions also live in
  `db/schema.sql`.
