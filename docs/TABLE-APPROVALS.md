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

None.
