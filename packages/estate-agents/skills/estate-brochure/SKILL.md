---
name: estate-brochure
description: Create or review property brochures through the DSH Estate Agents plugin. Use for any brochure request, including brochure, brocheur, brochuer, bricheur, booklet, leaflet, property particulars, sales pack or letting pack. Never generate a standalone brochure in the private workspace.
---

# Estate Agents brochures

Every brochure is an Estate Agents campaign output. The plugin keeps confirmed property facts, photographs, approved agency branding, versions and human approvals together. Do not create a DOCX, PDF or brochure-generation script directly in the private workspace.

## Workflow

1. Call `estate_brochure_context` first. It reports whether the organisation has the plugin enabled, an active approved brand, and suitable properties.
2. When the user has not identified a property, use the returned minimal property list. Select only when their wording identifies one property unambiguously; otherwise ask which property they mean.
3. Call `estate_brochure_property` before generation. It returns authorised confirmed facts, the current property revision, preparation status, missing information, available property assets and their sizes, and the latest campaign state. Never infer factual claims from photographs or fill missing commercial, room, facility or BER details.
4. If the plugin, brand or property preparation is incomplete, do not generate a local fallback. Give the account link returned by the tool and the precise next action:
   - enable **Estate Agents** for the agency;
   - upload examples and approve **Agency brand**;
   - create or open the property, upload its assets, and confirm extracted facts.
5. When `readiness.ready` is explicitly `true`, check `readiness.inputBudget`. If `selectionRequired` is true, ask the user which property files to include or propose a fitting selection for their confirmation. The selection plus `requiredBrandFiles` and `requiredBrandBytes` must fit within `maxFiles` and `maxBytes`. Call `estate_brochure_generate` with the property ID, its current revision, and a stable idempotency key. Pass `asset_ids` for an explicit selection. Omit it to use every available property file when they fit. Reuse the key only when retrying the same unchanged request. This creates an immutable campaign draft through the approved brand renderer.
6. Poll `estate_brochure_status` using the returned job ID until it succeeds, fails, or requires user action. Do not resubmit an unchanged job.
7. On success, call `estate_brochure_campaign` with the returned campaign ID. Present its preview links and direct the user to review copy, photograph order, crops, BER artwork and layout in **Properties → Campaign**.

## Approval boundary

The tools in this workflow do not activate agency brands, approve campaigns, publish listings or send email. Final approval requires current human review in the Estate Agents UI. Do not describe draft previews as final exports and do not bypass approval by copying generated files into the private workspace.
