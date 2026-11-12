# DSH staging schema reconciliation

This is the reviewed operating design for bringing the private, route-free
`dsh-office-staging` D1 database up to the current DSH schema. It is not a
production migration and contains no executable DDL.

## Authority and boundary

On 2026-11-11 the user approved the exact 11 staging-only table names and
purposes recorded in [TABLE-APPROVALS.md](TABLE-APPROVALS.md). The approval does
not cover production, another database, a local property master, or any helper
table. The migration must therefore create only:

- `organisation_logos`
- `google_login_transfers`
- `estate_operation_receipts`
- `office_drafts`
- `estate_voice_drafts`
- `estate_voice_chunks`
- `estate_voice_notes`
- `estate_transcripts`
- `estate_voice_quota`
- `estate_draft_material`
- `crm_brochure_styles`

Existing drifted tables may be rebuilt only under their existing names. The
CRM `d1_migrations` ledger is unrelated and must not be changed.

## Observed staging preconditions

The read-only capture used for the proposal contained 1,018 users, three
`estate_settings` rows and four `estate_brand_versions` rows. No brand version
referenced an estate job. The following tables were empty:
`estate_properties`, `estate_assets`, `estate_campaigns`,
`estate_campaign_files`, `estate_campaign_approvals`,
`estate_property_messages`, `estate_history`, `estate_jobs`,
`estate_storage_deletions`, `user_preferences` and `login_identities`.
`PRAGMA foreign_key_check` returned no violations.

These are guards, not durable facts. Repeat them immediately before execution
and abort on any difference. The helper-free strategy is invalid as soon as an
affected row or brand-to-job reference exists.

## Helper-free design

Generate one private, mode-0600 SQL import from a fresh mode-0600 D1 export and
the reviewed canonical `db/schema.sql`:

1. Start with `defer_foreign_keys` enabled. Assert the exact captured source
   definitions, exact row counts and exact `estate_settings` values. Assert the
   11 approved names are still absent.
2. Add `user_preferences.appearance` and `estate_settings.voice_enabled` in
   place. The latter defaults the three retained rows to disabled.
3. Because `login_identities` is guarded empty, rebuild it under the same name
   with the current Google-only constraint. Do not create
   `login_identities_google_only`.
4. Drop the empty property closure child-first, ending with the retired
   `estate_properties` master. Recreate only the retained existing names
   parent-first, with property IDs as external CRM references and no local
   property foreign key.
5. Create the 11 approved tables and their reviewed indexes and triggers. Use
   the post-cutover draft and voice cleanup triggers, none of which may mutate
   or reference `estate_properties`.
6. Assert exact target definitions, retained counts and settings values; assert
   every new table is empty and no schema object refers to
   `estate_properties`. Abort through an expression that raises if
   `pragma_foreign_key_check` returns any row; a bare
   `PRAGMA foreign_key_check` is insufficient because it only reports rows.
   Run the repository's complete schema metadata preflight before uploading a
   Worker.

No helper table is technically required while the guarded closure is empty.
The historical helper names `login_identities_google_only`,
`estate_assets_voice_new`, `estate_jobs_voice_new`,
`estate_voice_migration_brand_jobs` and
`estate_voice_migration_message_jobs` are expressly excluded.

## Atomicity and rollback

Cloudflare documents that D1 SQL-file imports run in an internal transaction;
explicit `BEGIN`/`COMMIT` wrappers must be removed. A failed import returns the
database to its original state. D1 enforces foreign keys and supports
`PRAGMA defer_foreign_keys=ON` for temporary in-transaction violations, but
`ON DELETE CASCADE` actions still execute, which is why every affected table
and reference is guarded empty before a drop.

Before a staging import:

1. Record the current Time Travel bookmark and a private full export.
2. Retain the SQL and manifest SHA-256 values and the source schema/count
   receipt.
3. Stop on any guard, import, foreign-key or metadata-preflight failure.
4. Use Time Travel only if the import unexpectedly commits an invalid state;
   it destructively overwrites the database and cancels in-flight work. Record
   the restore response's previous bookmark so that the restore itself can be
   undone.

The disposable Wrangler proof must cover a successful import, a deliberately
injected deferred foreign-key violation caught by that raising guard with
identical before/after logical database digests, and a precondition-drift
failure with identical before/after digests.

References:

- [D1 import and export](https://developers.cloudflare.com/d1/best-practices/import-export-data/)
- [D1 foreign keys](https://developers.cloudflare.com/d1/sql-api/foreign-keys/)
- [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)
- [CRM property cutover](CRM-PROPERTY-CUTOVER.md)

## Executed staging outcome — 12 November 2026

The approved helper-free import was applied to `dsh-office-staging` only after
the preconditions above and the failure/rollback proofs passed. The reviewed
SQL file had SHA-256
`8dd96428fcf195f6cd88d8cf69c0916226d085807a97022f321710e4ea1bab0c`.
It created exactly the 11 approved tables, introduced no helper table, did not
write the CRM migration ledger and removed the retired `estate_properties`
master.

The logical before/after comparison preserved all 2,716 existing rows across
33 retained tables, including the 1,018 users, three `estate_settings` rows and
four `estate_brand_versions` rows covered by the guards. The final remote
checks returned zero foreign-key violations, zero `d1_migrations` rows, zero
retired property-master tables and all 11 approved names present. Those checks
were repeated after the final staging qualification; production was not
changed.
