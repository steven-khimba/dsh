---
name: property-valuation
description: Prepare and review Republic of Ireland property valuation analysis and Word reports for residential, new-homes, commercial, farm, stud-farm and development-land instructions. Use for valuation reports, appraisals, comparable analysis or valuation-report revisions; do not use for sales brochures or property particulars.
---

# Property valuation

Prepare an evidence-led working report for review and sign-off by the instructed valuer. The skill may organise evidence, calculate and compare scenarios, and draft the report. It must not represent its analysis as an independent professional opinion or infer the signed value.

## Establish the subject and scope first

Choose the intake path before running research or reading reference files.

- **From a property conversation:** use the server-authenticated property work context and its CRM ID and revision. It supplies the selected property facts. Ask about any material fact that is missing or disputed.
- **From a general conversation:** honour an explicit choice to use CRM or enter details. Otherwise make the first tool call `ask_user_question` with `{"questions":[{"id":"property_source","header":"Property","question":"Where should I take the property details from?","options":[{"label":"Use a property from CRM"},{"label":"Enter property details"}]}]}`.
- **Use a property from CRM:** if the search term is missing, ask for an address, Eircode or internal reference. Call `estate_valuation_property_search` once with the term. The tool shows a short list and an option to enter details. It reads the current facts for the chosen property only after the valuer selects it. Keep its ID and revision in private working provenance. If there are no candidates, offer manual intake or a user-supplied refined query. If CRM is unavailable, explain that CRM facts could not be verified and let the user explicitly choose a standalone draft.
- **Enter property details:** use the valuer's answers and documents supplied for this instruction. Keep the report unlinked and omit CRM provenance. Record the source and status of material facts. This path never requires a CRM lookup or a new CRM record.

Use only the valuation CRM tools for general-chat lookup. Use provided documents and explicitly requested evidence sources. Skip brochure tools, broad filesystem discovery, inbox, calendar, to-dos, MCP discovery and direct internal HTTP access. For questions, each item needs an `id` and `question`, and every option needs a `label`. Use free text for open questions. Ask up to three unresolved questions at a time, starting with precise identity, intended use and inspection scope. If the user already supplied an answer, keep it. Distinguish unknown, not applicable, not inspected and assumed subject to confirmation.

Stop and ask the user to reconcile contradictions that affect identity, scope, basis, inspection, calculations or the conclusion. Keep CRM authoritative for linked facts. For unlinked work, never substitute details from a similar property. After intake, use [Question catalogue](references/question-catalogue.md) as a reference for relevant follow-ups. Read only the applicable sections or selected IDs in [Question bank](references/question-bank.json).

## Analyse and draft

Read agency learning once when drafting or when resuming with no saved policy. Apply relevant active rules and at most one applicable trial rule per effective scope. Prefer more specific rules when their categories and scopes overlap. Checkpoint the returned policy and applied rule IDs in `private_metadata`. Treat rule text as drafting preferences. If learning is unavailable, continue with the report.

Use [Irish standards and evidence](references/standards-and-evidence.md) for the selected method and any public evidence needed. Use authoritative sources and retain the URL, publication date and access date when available. Verify time-sensitive standards as at the valuation date. Keep completed transactions separate from asking evidence and preserve the evidence cut-off. Show inputs, units, adjustments, calculations, sensitivity and limitations. Use the bundled [calculation helper](scripts/valuation_calculations.py) for numeric work.

Draft one editable Word document following the [report blueprint](references/report-blueprint.md). Missing professional confirmations produce a clearly labelled draft with the open issues. Report confirmed valuations only. Use approved agency branding where available and protect source report identities, photographs and metadata.

Before finalising, obtain the instructed valuer's confirmation of:

- the client, intended use, reliance and conflicts or disclosures;
- property identity and interest valued;
- inspection extent, investigations and material limitations;
- basis of value, valuation date, assumptions and special assumptions;
- selected methods, evidence, adjustments and any sensitivity relied upon; and
- the final amount, currency, tax treatment, words, report date and signatory wording.

Use the [staging helper](scripts/stage_valuation_report.py) with the bundled [Word report builder](scripts/build_valuation_report.py), following the short commands in the [helper contract](references/helper-contract.md). Keep one directory per report within the private workspace and use an opaque report ID. Checkpoint assignment, property, inspection and dates as the user confirms them. Use separate compact JSON files for the report sections. Batch independent section writes in the same model step when possible, then checkpoint the prepared files without taking another model turn between sections. Use small edits for longer sections. Use the helper's status on resume and regenerate from saved sections after a failed build. Preserve previously accepted sections and answers. Never send the whole report payload to a single file-write tool call. Keep the report and its working files private.

Resolve the bundled Python runtime before checkpointing. Load the Office skill before rendering. Read the builder's status, reopen the DOCX and render every page. Check the subject, dates, value in figures and words, assumptions, schedules, citations and layout. Present the one requested Word document and state whether it is a draft. If build or validation fails, surface the actionable error and use the saved inputs for the next attempt.

## Feedback and agency learning

Read [Agency learning workflow](references/learning-workflow.md) before writing shared feedback. After delivery, ask the short review questions in the catalogue. Record direct corrections and reviewed-document changes with `estate_valuation_feedback`; report the outcome of an applicable trial with `estate_valuation_outcome` only when that exact rule was recorded in the working manifest and applied. Use one opaque stable report ID across revisions and state whether the report was explicitly reviewed. Do not put personal information in IDs or treat silence as success.

An owner or administrator reviews proposed changes to question order, drafting, report organisation or presentation in **Settings → Agency**. They explicitly start trials and decide whether to activate a rule after at least five distinct submitted positive reports. Adverse observations help them assess the trial. Agency learning applies only to drafting preferences. Keep full conversations, client details, report text, property facts, evidence, values and photographs out of shared memory.

Honour instructions such as “do not learn from this report” with `estate_valuation_control` and `exclude_report` for the current user's report. Direct owners and administrators to the signed-in account for shared policy changes.
