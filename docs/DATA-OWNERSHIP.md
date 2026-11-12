# Data ownership

## Authority

CRM is the sole mutable store for property and People records. Property identity,
address, category, price, room counts, confirmed facts and fact proposals belong
to CRM. The plugin calls CRM with the signed-in or persisted job actor and fails
closed if CRM cannot authorise or serve the request. It has no local master or
stale-data fallback. People already follows this boundary.

Marketing owns agency branding, source materials, transcripts, private drafts,
job state and generated artefacts. These records carry an agency-scoped CRM
property ID and, when derived from facts, the source CRM revision. They are not
editable property masters. An immutable brochure snapshot or historical output
may contain the facts it was generated from.

The property working area is a view of these existing owners, not a persisted
property master. CRM owns instructions, tasks, activity, operational records and
shared CRM documents. An instruction is identified by its CRM ID and belongs to
one CRM property; property-wide material is explicitly identified as such.
CRM validates that relationship and applies agency and role authorisation for
every read and mutation. Existing marketing history without a verified instruction
remains property-wide history; it must not be assigned by inference.

Private conversations and their property/instruction associations belong to the
individual user's organisation-scoped runtime. An association is a reference to
CRM identities, not authority to access those records; current CRM authorisation
is required when using the context. Associating an existing conversation does not
rewrite or share its earlier messages. Shared notes and documents are separate,
explicitly approved CRM records, and survive deletion of the private conversation.
Publication records exact source bytes and identity and does not make private
runtime storage available to other agency members.

The private trace archive is a derived, immutable copy of new runtime activity.
It carries the organisation, workspace and session identities of its source, but
it does not make the conversation shared or create another editable conversation
master. Final provider requests may include revision-bound CRM context that was
actually supplied to the model; those historical request bytes are evidence of
the run, not current CRM facts. The individual workspace owner remains the data
owner. Session and workspace deletion must remove the corresponding trace archive
before deletion is reported complete.

CRM's property-marketing commands operate on existing canonical crm_records.
Recognised facts update the typed record; additional facts retain provenance in
its material claims. Review/proposal metadata uses the existing CRM metadata
facility. No replacement property or People table is introduced.

## Changes and concurrency

Canonical mutations use CRM revision compare-and-swap and CRM idempotency receipts.
Catalogue edits immediately affect marketing reads. A changed canonical revision
invalidates the earlier fact confirmation and makes derived campaigns stale.

Local artefact approval records a review of a specific property revision. It does
not approve or update the canonical property. Rendering, approval, preview and
download check CRM's current revision and confirmation; a concurrent later edit
can make an artefact stale. CRM calls and D1 writes are not one atomic transaction.
Do not imply otherwise or treat local artefact state as canonical authority.

## Schema permission and enforcement

Any new table requires explicit user approval under
[TABLE-APPROVALS.md](TABLE-APPROVALS.md), including temporary migration helpers
and tables in the CRM repository. Ownership classification is not approval.

The repository check first checks the explicit table-permission register, then the
ownership inventory. The ownership guard forbids recreating `estate_properties`,
writing it, or referencing it from runtime source. Removed migration-only table
names are denied explicitly and cannot be restored through an approval entry.

These checks are release safeguards, not proof against arbitrary computed SQL or
semantic duplication inside an existing generic table. Reviewers must trace every
entity change to its owning service and inspect altered columns, APIs and payloads.
Do not change an inventory or approval register merely to clear a failed build.

Known enforcement blind spots, by design: the table-permission check executes
`db/schema.sql` in SQLite and compares the tables it really creates with the
scanner output, so the canonical schema cannot hide a declaration from the
scanner. Everything else is pattern-matched source text: DDL assembled at
runtime beyond the reviewed dynamic declarations, anything under `dist/` or
`node_modules/`, and tables created by the external CRM
service are invisible to the guards. Recorded approvals are prose: a reviewer
must still verify that each quoted approval is a real user instruction for the
exact table name and purpose.

`db/schema.sql` is the only DSH D1 database schema source. Fresh installs do not
run a cutover sequence. Existing D1 databases must match that schema before
deployment. Private workspace Durable Object storage retains supported historical
data through additive, idempotent upgrades; it must not require conversation deletion.

Private trace archives belong to the individual organisation-scoped runtime. R2 archives are derived historical snapshots, retained until session/workspace deletion. Archive cursors and request outbox use existing Durable Object key-value storage; no tables are introduced.
