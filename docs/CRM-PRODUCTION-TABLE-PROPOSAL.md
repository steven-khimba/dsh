# CRM table proposal for the property-work release

Status: **approved for CRM staging and production on 12 November 2026** by the
user's exact response **“i approve them”** to the named-table approval request.
See both repositories' table-approval registers. The deployment request alone does not
authorise table creation under `AGENTS.md`. The 11-table approval in
`TABLE-APPROVALS.md` applies only to the DSH staging D1 database and does not
cover these CRM Durable Object tables.

The current CRM candidate declares the following tables in its agency-store
migrations. Each store belongs to one CRM agency. Existing generic records and
user-editable metadata are not suitable authorities for these server-controlled
proofs and counters: the proofs must not be forgeable through ordinary record
editing, and quota updates must be atomic with intake reservation. A redesign
using existing storage would need to preserve those properties and be separately
reviewed.

| Table | Purpose and relationships | Retention and migration impact |
| --- | --- | --- |
| `crm_website_intake_usage` | Daily per-agency and per-actor submission and byte counters, reserved atomically with website intake. The store itself supplies the agency boundary; `scope` identifies the actor or agency counter. | Migration 17 creates it. Rows for earlier days are deleted on a subsequent reservation; current-day rows remain until then. No historical usage is backfilled. |
| `crm_record_attestations` | Server-authored review proofs for property marketing, BER and instruction marketing, linked to `crm_records` by record ID and scope. Each proof records a revision, content fingerprint, reviewer and time. | Migration 18 creates it. Changed content invalidates a proof; record deletion cascades. Existing records need fresh review rather than inferred approval. |
| `crm_brochure_queue_proofs` | Server-authored proof that a brochure was queued after the required checks, linked one-to-one to `crm_brochures`. | Migration 19 creates it. The foreign key restricts deletion of a referenced brochure; proof retention follows the brochure. Older queued jobs without proof fail closed and require a new qualified queue operation. |

These declarations were added and exercised in staging before the missing
approval was identified. That was contrary to the table-approval policy; the
staging stores may already contain the tables and must be audited before any
cleanup or further migration. Do not interpret their existence as approval. No
approval existed for these names at that time; the subsequent approval is recorded above.

If explicitly approved for the relevant environments, record the user's exact
approval in the CRM table-approval register before any further execution, audit
the actual staging stores, and verify the production agency migration and
rollback/recovery path before deploying. Approval of these tables would not by
itself grant full CRM agency activation: that is a separate release-scope
decision. The currently enabled production agency is `catalogue_demo`, so the
property-work operations remain unavailable at that scope.
