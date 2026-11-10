---
name: estate-brochure
description: Create or review property brochures through the DSH Estate Agents plugin, including brochures based on a property walkthrough recording, agent voice note or transcript. Use for any property brochure, brocheur, brochuer, bricheur, booklet, leaflet, property particulars, sales pack or letting pack.
---

# Estate Agents brochures

Every brochure is an Estate Agents campaign output. The plugin keeps confirmed property facts, photographs, approved agency branding, versions and human approvals together. Do not create a DOCX, PDF or brochure-generation script directly in the private workspace.

The sale or letting PDF layout comes from the approved agency brand. An agency administrator can select **Editorial A4** under **Agency brand → Adjust brand specification** for a photo-led brochure with a branded masthead, gallery, property details and uploaded floor plans.

When the user supplies a recording or transcript, read [Voice note intake](references/voice-note-intake.md) before treating it as property evidence. The recording can supply candidate facts and descriptions. Property photographs, plans and branding come from the agency's authorised assets.

## Workflow

1. For a new brochure, direct the user to **Properties** and ask them to open the relevant property. Use the Properties link returned by `estate_brochure_context` when a link is needed.
2. In a CRM property, use **Photos and media** to tick **Brochure** on the photos to include, drag them into order and save. An optional room label appears as a caption. Use **Show archived photos** to find and restore an archived photo before selecting it. Use only confirmed details and never infer room dimensions or features from photographs.
3. Create the draft from that property page. The CRM renders only the saved, flagged photos, in their saved order. The page shows any missing instruction approval or brand setup. Properties in Marketing Studio use the **Campaign** tab to start a draft.
4. Review the draft preview and approve it in the property page. For an existing Marketing Studio campaign, the read-only `estate_brochure_property`, `estate_brochure_status` and `estate_brochure_campaign` tools can report readiness, job status and available previews.

## Approval boundary

The tools in this workflow do not activate agency brands, approve campaigns, publish listings or send email. Final approval requires current human review in the Estate Agents UI. Do not describe draft previews as final exports and do not bypass approval by copying generated files into the private workspace.
