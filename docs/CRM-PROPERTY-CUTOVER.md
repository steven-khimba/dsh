# CRM property cutover

This cutover removes the DSH plugin's `estate_properties` table only after every frozen property row has been imported into CRM with the same UUID and independently verified. Property-linked operational artefacts remain in DSH: assets, campaigns, messages, history, voice evidence, transcripts, and private draft material.

The generator is offline. It never connects to D1 or CRM and never executes the generated SQL.

## Required inputs

Use one final production D1 export taken after property writes have been stopped. Keep it under `.data/` with mode `0600`; it contains private customer data. Do not paste or log its rows.

The CRM verification receipt must have this exact shape:

```json
{
  "properties": [
    {
      "organisationId": "agency-id",
      "legacyId": "property-uuid",
      "crmId": "property-uuid",
      "sourceDigest": "lowercase-sha256"
    }
  ]
}
```

There must be exactly one receipt entry for every `estate_properties` row in the frozen export. `crmId` must equal `legacyId`; address matching is not accepted. `sourceDigest` is SHA-256 of stable JSON for the complete raw legacy row: recursively sort object keys, preserve SQLite values and JSON-string columns as stored, then serialise without extra whitespace. The CRM import operator must produce the receipt from the import verification result, not by reading DSH addresses back from CRM.

The target is the reviewed `db/schema.sql` in which `estate_properties`, its foreign keys, and `office_drafts_property_deleted` are absent.

## Generate the private SQL file

```sh
node --experimental-sqlite scripts/crm-property-cutover.mjs \
  --snapshot .data/backups/<freeze>/dsh-office-production.sql \
  --schema db/schema.sql \
  --receipt .data/backups/<freeze>/crm-property-import-receipt.json \
  --out .data/backups/<freeze>/crm-property-cutover.sql
```

The output path must be beneath ignored `.data/`, must not already exist, and is written with mode `0600`. The command prints only the relative output path, never SQL or row content.

Generation stops unless:

1. The affected source tables, indexes, and triggers match the reviewed production predecessor, including its known campaign-column extension.
2. The receipt is an exact identity-and-digest match for the frozen property set.
3. Every retained source column has an exact target counterpart.
4. The target has no `estate_properties` table or foreign key and contains the reviewed retained indexes and triggers.
5. The frozen retained rows satisfy the target constraints in an in-memory qualification database.

## What the SQL does

The generated file contains no explicit transaction wrapper; D1 must import the whole file as one implicit transaction.

Before destructive statements it compares every affected live table, index, trigger, and row with the frozen export. Row checks serialise all columns with `json_array`, order by the complete primary key, join rows with newlines, and compare against the SQL-quoted frozen value. A false condition deliberately evaluates `json_extract('[]','$[')`, aborting the import.

It then:

1. Drops cleanup, quota, asset-guard, voice, and obsolete property-draft triggers so table removal cannot enqueue R2 deletions or erase drafts.
2. Drops the full foreign-key closure children-first, ending with `estate_properties`.
3. Recreates the same eleven retained table names from the target schema, parents-first.
4. Restores every retained row with explicit-column plain `INSERT` statements. R2 storage keys and all other values are copied exactly; no conflict suppression is used for restored rows.
5. Recreates the original indexes and target trigger implementations. The voice-source deletion trigger retains transcript tombstoning and provider cleanup but no longer mutates canonical property facts. `office_drafts_property_deleted` is not recreated.
6. Repeats exact all-column row checks, requires an empty `PRAGMA foreign_key_check`, and proves that neither the table nor any target foreign key references `estate_properties`.

No jobs, settings, brand tables, voice quota, storage-deletion queue, office drafts, or other D1 tables are rebuilt. No new table name is introduced.

## Operator sequence

1. Stop property mutations and drain in-flight property jobs.
2. Take and permission-lock the final D1 export.
3. Import the exact frozen property rows into CRM, preserving UUIDs, then obtain the verification receipt.
4. Generate the SQL file and retain its command exit status and SHA-256 in the change record.
5. Review the generated file without copying row content into tickets or logs.
6. Import it as one D1 SQL file in the approved maintenance window.
7. Confirm the import completed, `PRAGMA foreign_key_check` is empty, `estate_properties` is absent, and application reads resolve the same UUIDs through CRM.

If any assertion or constraint fails, the D1 import transaction must roll back. Do not edit out an assertion or add `OR IGNORE`; take a new final snapshot, repeat CRM verification, and regenerate.
