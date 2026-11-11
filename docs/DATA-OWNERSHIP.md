# Data ownership

## Decision

CRM is the intended authority for a property's identity and confirmed facts.
Marketing must reference that identity when managing materials, campaigns,
approvals and generated outputs. A revisioned, immutable brochure snapshot is
valid; a separately editable copy of the property master is not.

Before implementing a new entity feature, trace its current UI, API and storage
owner. Extend the owner's API. Describe the owner and identifier in the change,
including agency scope and any snapshot revision or child-record relationship.
Changing the navigation does not establish shared data ownership.

Any new table additionally requires explicit user approval under
[`TABLE-APPROVALS.md`](TABLE-APPROVALS.md). Classifying it in the ownership inventory
does not grant that approval. This applies to temporary migration helpers and to
the CRM repository as well as the plugin.

## Existing exception

The CRM integration and DSH `estate_properties` currently hold independent records.
The combined Properties page displays both sources without deduplicating them.
The legacy estate store remains writable for existing workflows. This release
adds prevention checks; it does not migrate or reconcile those records.

The legacy exception is bounded by the checked-in ownership contract. It must not
be used as an example for a new store. Any necessary change to that exception
must explain the migration impact and include regression tests; silently updating
the inventory to clear a failed build defeats the safeguard.

## Enforcement

`docs/property-ownership.json` records the reviewed persistence inventory and
legacy property write surface. The ownership check is included in `npm run check`,
which runs in pull-request CI, on pushes to main, and before deployment. Mutation
tests demonstrate that unclassified storage and additional legacy writes fail.

This is a release guard, not a mathematical guarantee. It inspects literal SQL
declarations and known legacy writers; it does not prove the behaviour of arbitrary
computed SQL, an ORM or an external service. Reviewers must also assess changed
columns and recognise semantic duplicates hidden behind an unrelated name. Review
every storage and entity API change against the ownership decision, rather than
approving an inventory change on its own.

## Closing the legacy exception

1. Create an agency-scoped mapping from each legacy property ID to a CRM ID;
   explicitly review ambiguous matches instead of merging by address.
2. Preserve materials, campaigns, approvals, provenance and revisioned history.
   Reconcile conflicting facts with an auditable decision.
3. Route all property creation and fact updates through CRM. Marketing writes only
   its own related records. Verify that creation, editing, search and brochure
   generation resolve the same property identity and enforce agency isolation.
4. Reconcile record and asset counts, exercise rollback, retire the old master
   write paths, then remove their contract exceptions.

Until those steps are complete, release notes must describe the UI as a combined
collection, not a consolidated database.
