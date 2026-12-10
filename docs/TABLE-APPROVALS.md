# Table approvals

## Rule

The user requires explicit permission before any new table is created. This covers
permanent, temporary, staging, migration-helper and ORM-generated tables, including
tables in another service or repository used by this app.

No new tables are approved as part of the CRM consolidation. The instruction to
make CRM the sole property and People store authorises removing duplicate storage;
it does not authorise adding replacement tables.

Before introducing a table, present its exact name and purpose, the existing
storage considered, ownership, relationships, retention and migration impact.
Record the user's actual approval here and in the machine-readable approval
register. Do not infer approval from silence, a general feature request, an agent
plan or a deployment instruction.

## Existing baseline

Tables present before this rule are recorded as existing storage, not as newly
approved additions. Removing a table does not authorise recreating it later as a
new store. The ownership inventory cannot grant approval by itself.

## New approvals

### 2026-11-21 — Shared Eircode address cache

Exact user approval: **“Yes do the d1 database option, make sure there is audit
data of changes and any extra data we might have like coordinates etc”**. This
responded to the proposal: **“I’d use `eircode_address_cache` in the existing D1
database, with one row per normalised Eircode and fields for the address, source,
source record reference and verification date.”** The user had also confirmed the
intended entity immediately beforehand: **“I thought we were creating a new
address table keyed by eircode?”**

`eircode_address_cache` is a shared, user-independent lookup cache keyed by one
normalised Eircode. It stores the latest address, optional WGS84 coordinates,
source provenance, publication and verification timestamps, extra public-source
details, and an inline bounded audit history of prior revisions. Its owner is the
DSH workspace lookup service. It may contain only facts derived from licensed or
public evidence; it must not contain private chat content, CRM property identity,
an organisation relationship or a user relationship. CRM remains the sole
mutable authority for property records. Audit history is retained inline in this
table, so this approval covers no audit, staging, helper or relationship table.

### 2026-11-21 — Private email address book

Exact user approval: **“I approve their creation and update the remaining dependencies”**,
responding to the three tables named for the `dsh-email@0.31.0` upgrade.

The email plugin owns these tables in the private workspace runtime's
`$DSH_HOME/data/dsh-email/contacts-v2.sqlite3` file. The approval is scoped to the
plugin's SQLite schema in `node_modules/dsh-email/lib/contacts.js`.

- `contact` stores recipient names, unique email addresses and usage data for
  address-book suggestions.
- `meta` records the one-time import of the existing `contacts-v1.json` address
  book. The plugin retains the source file.
- `sync_state` stores a cursor and timestamp per directory source so a sync
  can resume from its last position.

Where a legacy JSON file exists, it supplies the existing contacts. The SQLite
store provides indexed lookup and tracks import and sync progress. The three
tables share the workspace file and have no foreign keys to one another or to
CRM. The plugin prunes automatically learned contacts to 5,000 entries.
The import marker and any cursor state persist with the file for the life of
the runtime. The file is outside the hosted workspace checkpoint and is
discarded when the container is destroyed. This approval covers only those
three tables and their stated purposes in the workspace email plugin.

**Current note:** the plugin is now pinned at `dsh-email` 1.1.1. This approval
remains scoped to the three tables and purposes above, whose schema is still
`node_modules/dsh-email/lib/contacts.js`.

### 2026-11-17 — Website page identity migration

Exact user approval: **“Approve this migration table”**, responding to the
request for `estate_website_pages_site_scope_migration`.

DSH Marketing may use this helper only within one atomic migration of the
existing website page and page-version tables. It may temporarily hold those
rows while the migration removes organisation-only slug uniqueness and retains
site-scoped uniqueness. Preserve page IDs, version history, publication
pointers, ownership and relationships. Remove the helper in the same migration
and retain no data in it. This adds no durable entity or additional table name.

### 2026-11-17 — Native iOS login identity migration

Exact user approval: **“Approve this exact table (Recommended)”**, responding
to the question: **“May the spec include the temporary table
`login_identities_ios_rebuild`, solely to rebuild `login_identities` so it
accepts verified Google and Apple identities, with the temporary name removed
when the migration completes?”**

The account-authentication service may use `login_identities_ios_rebuild` only
within one atomic migration of the existing `login_identities` table. The helper
temporarily holds the existing identity keys, user relationships and creation
timestamps while the provider constraint changes from Google-only to the closed
Google/Apple union and the canonical table gains one nullable encrypted provider
credential for Apple revocation. Preserve all existing rows and uniqueness,
recreate the user index, and remove the helper name before the migration commits.
The helper has no independent retention and establishes no new identity owner.

### 2026-11-16 — Consumer website News media

Exact user approval: **“Approve this table”**, responding to the explicit
question asking permission to add the DSH table `estate_website_media` described
in `/Users/stevenkearney/dev/re-web/docs/NEWS-MEDIA-TABLE-PROPOSAL.md`.

`estate_website_media` is the DSH Marketing-owned, agency-scoped inventory for
private Consumer Website News hero-image objects and their upload reservation,
verification and retryable deletion lifecycle. It may contain only the approved
`news_hero` kind and introduces no page copy, consumer identity, external URL,
gallery, public bucket or additional table. The existing
`estate_website_pages` and `estate_website_page_versions` tables remain the
editorial source of truth.

### 2026-11-16 — Consumer website accounts and editorial pages

Exact user approval: **“Yes”**, responding to the two explicit questions that
named the nine tables in
`/Users/stevenkearney/dev/re-web/TABLE-PROPOSAL.md` and asked permission to
create them for buyer accounts, favourites, saved searches, submissions and
staff-managed page versions.

This DSH repository owns only the following two approved tables:

- `estate_website_pages`: agency/site-scoped public page identity, page type,
  slug, revision and current published-version pointer. DSH staff publishing
  owns this record; it stores no CRM property facts or consumer credentials.
- `estate_website_page_versions`: immutable structured draft versions linked to
  one `estate_website_pages` record. Publishing moves the parent pointer; it
  does not rewrite a saved version. Versions are retained until staff delete a
  page and its history.

The remaining seven approved `consumer_*` tables belong to the consumer website
repository and are not authorised declarations in DSH. No helper, index-table,
property-master or other table name is included in this approval.

### 2026-11-14 — Production campaign constraint migration

Exact user approval: **“Approve the three migration tables”**, responding to the
request for the temporary production D1 migration-helper tables
`estate_campaigns_rebuild`, `estate_campaign_files_rebuild` and
`estate_campaign_approvals_rebuild`.

DSH Marketing owns these helpers. They may be used only to copy the existing
campaign, campaign-file and campaign-approval records while changing
`estate_campaigns` from `UNIQUE (property_id, version)` to
`UNIQUE (organisation_id, property_id, version)`. The file and approval helpers
must mirror their current foreign-key relationships to the campaign helper. They
may exist only during the migration and must be renamed to the existing canonical
table names before completion; they add no durable entity or data owner.

The approval also covers dropping and recreating the existing
`estate_campaigns`, `estate_campaign_files` and `estate_campaign_approvals`
definitions within that migration transaction and recreating the existing
`estate_campaign_storage_quota` trigger. It requires preservation checks, a
campaign-write pause and a recovery bookmark. No other table is included.

### 2026-11-12 — CRM property-work release

Exact user approval: **“i approve them”**, responding to the request for
`crm_website_intake_usage`, `crm_record_attestations` and
`crm_brochure_queue_proofs` in CRM staging and production. Their purposes and
scope are in [CRM-PRODUCTION-TABLE-PROPOSAL.md](CRM-PRODUCTION-TABLE-PROPOSAL.md)
and the owning CRM repository's `docs/TABLE-APPROVALS.md`. No additional helper
tables or full-agency activation are included.

### 2026-11-11 — DSH staging schema reconciliation

Exact user approval: **“Approve these 11 staging tables”**. This was given in
response to the exact names and purposes documented in the reviewed staging
reconciliation proposal. The approval is limited to the existing
`dsh-office-staging` D1 database. It does not authorise production tables, any
other environment, a replacement property master, or temporary, staging or
migration-helper table names.

Approved names and purposes:

- `organisation_logos`: one validated and resized Office header logo per DSH
  organisation.
- `google_login_transfers`: expiring, operator-approved mappings used to move an
  existing DSH user to Google-only login.
- `estate_operation_receipts`: short-lived idempotency receipts for guided
  estate operations.
- `office_drafts`: private, per-user revisioned workspace drafts.
- `estate_voice_drafts`: resumable metadata for an in-progress private voice
  upload.
- `estate_voice_chunks`: ordered private-object receipts for resumable voice
  upload chunks.
- `estate_voice_notes`: durable lineage and provider evidence for a published
  voice-note asset.
- `estate_transcripts`: revisioned transcript evidence derived from a voice
  note.
- `estate_voice_quota`: per-agency daily source-audio reservations and usage.
- `estate_draft_material`: private property-marketing files staged before an
  explicit attachment to a CRM property.
- `dsh_brochure_styles`: the current revisioned agency brochure presentation
  override owned by DSH marketing. Renamed from `crm_brochure_styles` on
  2026-11-15 at the user's direction (same table, no new table, no data
  rewrite; existing databases run
  `db/operations/upgrade-dsh-brochure-table-names.sql` first). The same rename
  covers `crm_brochure_reservations`, `crm_brochure_source_assets` and
  `crm_brochure_files`, now `dsh_brochure_*`.

The approved migration must use these exact table names only, preserve existing
users and settings, introduce no helper table, retain CRM as the sole property
authority, and fail closed if the reviewed empty legacy-property and artefact
preconditions have changed.

**Current note:** `google_login_transfers` from the 2026-11-11 list has since
been retired; see `retiredTables` in `docs/table-permissions.json`. The entry
above remains a historical approval record.

### 2026-12-08 — Per-user model usage aggregates

Exact user approval: **“tables approved, calendar periods, separate Automation
row. implement the plan completely and test it ensure the code is to a high
standard”**, responding to the proposal for `model_usage_user_daily` with
calendar-period reporting and a separate Automation row.

`model_usage_user_daily` stores per-member, per-UTC-day model usage aggregates:
admitted request count, uncached input tokens, output tokens, cache read and
write tokens, and reasoning tokens where the provider reports them. Unattributed
automation uses the reserved `user_id` value `system`. It is owned by the DSH
gateway identity and accounting surface and is scoped to one organisation. It
contains no prompt, response, tool payload, credential or CRM record, and has no
relationship to property or People records. Rows are retained for 400 days and
then pruned by the daily scheduled job. The existing `model_usage` table remains
the organisation-wide daily request quota counter. Existing D1 databases run
`db/operations/add-model-usage-user-daily.sql` before deployment; no historical
usage can be backfilled because earlier requests carried no user or token
attribution. This approval covers only the named table and its index.

### 2026-12-09 — Merge workspace tickets into workspace sessions

Exact user approval: **“Whether to merge workspace_tickets and workspace_sessions,
which needs table approval - yes tables are approved.”**

Approved scope: retire the `workspace_tickets` table by merging its rows into
the existing approved `workspace_sessions` table, distinguished by a new
`kind` column (`'ticket'` for one-time launch tickets, `'session'` for browser
workspace sessions). No new table name is introduced. The merged table keeps
the existing columns and foreign keys (`workspace_id` → `workspaces`,
`session_hash` → `sessions` ON DELETE CASCADE) and the existing expiry
cleanup. It is owned by the gateway workspace routing/lifecycle surface.
Existing D1 databases run `db/operations/merge-workspace-tickets-into-sessions.sql`
(copy ticket rows, then drop `workspace_tickets`) before deploying code that
reads the merged shape. No other table is included.
