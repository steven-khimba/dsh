# Data ownership and navigation

## New tables require explicit user permission

Do not create a new database table without the user's explicit approval of its
name and purpose. This includes permanent, temporary, staging, migration-helper,
ORM-generated and service-owned tables, in every connected repository or service.
A feature request, a refactor, a migration request or permission to deploy does
not by itself authorise a new table. Agent delegation does not grant approval.

Before requesting approval, inspect the existing schema and owning service and
prepare a concrete proposal: table name, purpose, why existing storage is
insufficient, data owner, relationships, retention and migration impact. Continue
independent work while approval is pending. Do not add a table first and seek
approval afterwards, or treat silence as approval.

Record the exact approval and approved scope in `docs/TABLE-APPROVALS.md` before
adding its schema declaration. Never manufacture an approval or update a checked-in
allowlist merely to clear a failing check. Existing tables are a baseline, not
permission to introduce more tables. Approval of one table does not cover another.

## Ownership and navigation

Before adding persistence, an entity API, or a top-level navigation section, read
`docs/DATA-OWNERSHIP.md` and trace the existing entity from its UI to its owning
service. Extend that owner instead of creating a second editable master.

- CRM is the intended authority for property identity and confirmed property facts.
  DSH marketing owns materials, campaigns, approvals and generated outputs.
- The existing `estate_properties` store is explicitly recorded legacy debt, not
  a precedent for new property storage. Do not add another master or broaden its
  write surface. Do not claim the stores are consolidated after a navigation edit.
- New persistence must be classified in the ownership contract. Do not refresh
  the contract merely to make a failing check pass: explain the owner, identity,
  relationships and migration impact in the change, and add relevant tests.
- Never match or merge live property records solely by address. Migration requires
  explicit mappings, agency isolation, conflict review and preservation of assets,
  approvals and history.
- Keep one Properties section. Chats and Files are not top-level sections;
  conversations remain accessible through workspace history and Today. Connections
  belongs in Settings. Preserve old links and saved layouts without restoring
  duplicate navigation.
- Run `npm run check` before release. It includes the ownership guard and its
  mutation tests; the deployment script runs the same checks.
