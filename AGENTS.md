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

- CRM is the sole authority for property identity, property facts and People records.
  DSH marketing owns materials, campaigns, approvals and generated outputs.
- The `estate_properties` master is retired. Do not recreate it, introduce another
  master or retain a runtime read/write fallback. CRM outages must fail closed.
  Local materials and campaigns carry CRM IDs and source revisions; their content
  and approval are derived artefacts, never canonical property facts.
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

## Test gates and provider costs

Use deterministic fixtures for model, voice, vision and other metered-provider
behaviour in CI, local checks and release acceptance. Do not submit test prompts
or start provider-backed jobs against staging or production. Keep provider
credentials out of test fixtures. Live diagnostics that incur provider costs
require a separate, explicit request and never gate a release.
