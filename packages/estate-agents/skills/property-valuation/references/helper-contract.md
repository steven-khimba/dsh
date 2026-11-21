# Report and calculation helper contract

Resolve the bundled Python runtime through the workspace dependency tool. Use
that interpreter for both helpers; keep inputs and outputs in the private
workspace. The examples below use `PYTHON_BIN` for the resolved interpreter and
`SKILL_DIR` for this skill's absolute directory. Do not use the shared skill
directory to store reports, interview answers or feedback.

```sh
"$PYTHON_BIN" "$SKILL_DIR/scripts/build_valuation_report.py" report-input.json report.docx
"$PYTHON_BIN" "$SKILL_DIR/scripts/valuation_calculations.py" calculations-input.json --output calculations.json
```

The builder prints JSON `{ok,status,output,issues}`. Exit zero can mean **draft**:
read `status` and every issue. Invalid shapes return an error and exit two.
Rendering and visual review remain separate required steps. Optional
`--calculations calculations.json` accepts only a schedule whose confirmed inputs
recompute to exactly the supplied results; it does not trust supplied totals.

For a typical draft, start from the complete structural example at
`references/report-sections.example.json`, replace its synthetic values and
checkpoint the prepared sections in one validation pass:

```sh
REPORT_WORK="/workspace/.valuation-reports/opaque-report-id"
"$PYTHON_BIN" "$SKILL_DIR/scripts/stage_valuation_report.py" checkpoint "$REPORT_WORK" report-sections.json --report-id opaque-report-id
"$PYTHON_BIN" "$SKILL_DIR/scripts/stage_valuation_report.py" build "$REPORT_WORK" report.docx
```

`checkpoint` accepts one object keyed by supported section name. It validates
every supplied section before publishing the new manifest, initialises the work
directory when needed and preserves omitted existing sections on a later call.
This makes one prepared batch suitable for the initial draft and smaller batches
suitable for corrections. Write the batch in one file operation only when its
content is comfortably inside the file tool's input limit. Keep longer sections
in separate files and use `put` so a truncated tool argument cannot become the
report source.

The lower-level commands remain available for a report assembled over several
model steps or for an unusually large section:

```sh
REPORT_WORK="/workspace/.valuation-reports/opaque-report-id"
"$PYTHON_BIN" "$SKILL_DIR/scripts/stage_valuation_report.py" init "$REPORT_WORK" --report-id opaque-report-id
"$PYTHON_BIN" "$SKILL_DIR/scripts/stage_valuation_report.py" put "$REPORT_WORK" assignment assignment.json
"$PYTHON_BIN" "$SKILL_DIR/scripts/stage_valuation_report.py" put "$REPORT_WORK" property property.json
"$PYTHON_BIN" "$SKILL_DIR/scripts/stage_valuation_report.py" status "$REPORT_WORK"
"$PYTHON_BIN" "$SKILL_DIR/scripts/stage_valuation_report.py" build "$REPORT_WORK" report.docx
```

Use an opaque report ID without client or property details. `put` accepts one
top-level report section at a time, validates its JSON shape and Word-safe text,
and stores an atomic, checksummed checkpoint. Supported names are `assignment`,
`property`, `dates`, `inspection`, `covering_letter`, `sections`, `evidence`,
`calculations`, `assumptions`, `limitations`, `standards`, `valuation`,
`professional_review` and `photos`. Each section is limited to 512 KiB.
`private_metadata` is also supported for CRM identity and revision, interview
provenance and applied learning IDs. It stays in the private checkpoints and is
deliberately excluded from the report-builder payload and generated document.

`status` verifies every checkpoint and reports `missingCoreSections` plus
`readyForDraft`. `build` re-verifies the checksums, assembles the current input
and calls the same Word builder. It writes the DOCX atomically and leaves all
checkpoints intact after either success or failure, so correction and generation
can be retried without repeating intake. A successful build may still be a draft;
read its `status` and `issues`. Do not edit checkpoint files directly. The staging
helper deliberately does not store CRM data elsewhere or create a property record.
Concurrent updates are serialised with a local file lock. Batch checkpoints are
published together at the manifest boundary, and an invalid section prevents the
entire batch from being published. Section checkpoints are
immutable and content-addressed; a completed section write cannot invalidate the
last committed manifest if a process stops before publishing its replacement.

## Report input

- `assignment`: `client_name`, `addressee`, `purpose`, `county`, positive integer
  `property_count`, and optional `letter_subject`. Resolve a portfolio's identity
  per asset; optional `properties` must agree with the stated count. The helper
  is a report component builder, not a portfolio valuation aggregation engine.
- `property`: `address`, `county`, `category`, `interest`. Current CRM identifiers,
  revision, interview answers, sources and applied learning IDs also belong in a
  private report manifest; they are references, never a replacement CRM master.
- `dates`: separate ISO calendar dates `valuation` and `report`. Set
  `inspection` only for an actual physical or external inspection. For a
  desktop instruction leave `inspection` empty. Optional `instruction` and
  `desktop_review` dates appear under their own labels when supplied.
  `inspection`: `type` (`physical`, `desktop`, `external`), optional
  `physical_inspection` boolean and `limitations` text.
- `covering_letter`: optional prose or `{date,addressee,subject,body,closing,
  signatory,signatory_title}`. Supply explicit enclosure and signatory wording;
  nothing is copied from the bundled example.
- `sections`: narrative `location`, `description`, `services`, `tenure`,
  `planning`, `condition`, and optional `methodology` and `reconciliation`.
  Include sourced market context, adjustments and sensitivity in the analysis
  narratives where relevant. Explain differences between computed indications
  and the confirmed conclusion. Multiple selected methods require a methodology
  or reconciliation narrative. Other Word components may be added with the
  Office document skill; repeat rendering and review after editing.
- `evidence`: rows with a unique `id`, `description`, `status` (`supplied`,
  `observed`, `assumption`, `calculated`), `transaction_status` (`completed_sale`,
  `asking_price`, `agreed_sale`, `letting`, `asking_rent`, `not_applicable`), and
  `source: {title,date,url?}`. URLs must use HTTP/HTTPS. Record verification,
  valuation-date relevance and limitations in the description/narrative and
  private source manifest; the helper does not establish their truth.
- `calculations`: operation rows described below. Selected valuation operations
  must include nonempty `evidence_refs` matching the evidence IDs above. The
  calculation schedule currency must match the valuation conclusion currency.
- `assumptions`: `{text,confirmed}` rows. `limitations`: explicit text rows.
  `standards`: `{title,version,verified_date,url}` rows using checked official
  sources appropriate to the assignment. Do not fill these from memory.
- `valuation`: `basis`, `amount` as an unformatted decimal string, `currency`
  (normally `EUR`), `tax_treatment`, `confirmed`, `methodology_confirmed`,
  `material_assumptions_confirmed`, `confirmed_by`, ISO `confirmed_at`.
- `professional_review`: `review_confirmed`, `material_facts_confirmed`,
  `reliance_and_conflicts_confirmed`, `inspection_scope_confirmed`,
  `tax_and_costs_confirmed`, `signatory_qualified_confirmed`,
  `selected_method_ids` (calculation operation IDs), `confirmed_by`,
  `qualifications`, ISO `confirmed_at`. Optional `signatory_name` and
  `signatory_title` identify a different confirmed signatory when applicable.
  Otherwise the signature space names the qualified reviewer.
- `photos`: optional rows `{path,caption,alt_text,source,date,
  permission_confirmed,identity_confirmed,current_relevance_confirmed}`. Use
  authorised PNG/JPEG files and ISO dates; source/date appear beside captions.
  Historical images need a current relevance decision, not an invented new date.

All confirmation booleans default to unconfirmed. Set them true only after the
responsible person actually confirms the relevant matter. They record a human
attestation; the software cannot establish professional competence, evidence
quality, standards compliance or a defensible opinion. The helper keeps
unconfirmed, contradictory or unsupported inputs visibly draft. It generates
amount-in-words from the rounded amount and prints interest, basis, date and tax
treatment with the conclusion. It does not create an autograph or digital
signature. Review the complete final document before presenting it as final.

## Calculation input

Top-level `{currency,operations}`. Every operation needs unique `id`, `method`,
`inputs_confirmed: true`, the applicable method inputs, and `evidence_refs` when
it is a selected valuation method. Percentages are whole percentages, so `5`
means five per cent, not `0.05`. Use decimal strings for money and rates.

- `area_conversion`: `value`, `from_unit`, `to_unit`. Supported pairs are
  `sqm`/`sqft` and `hectare`/`acre`. A conversion is not a valuation method.
- `comparable_analysis`: `subject_area`, `area_unit`, `comparables` with
  `{id,price,area,evidence_status,adjustments_percent}`, optional `selected_rate`.
  Evidence status must stay explicit; adjustment percentages are additive.
  Without a selected rate the helper calculates a median diagnostic, which the
  valuer must review before adopting. Never treat asking prices as transactions.
- `income_capitalisation`: `net_annual_rent`, `yield_percent`.
- `discounted_cash_flow`: `discount_rate_percent`, `cash_flows` with integer
  `period` and `amount`, optional `terminal_value` and `terminal_period`. Periods
  must use the same interval as the discount rate. This helper does not calculate
  irregular dated cash-flow intervals.
- `residual`: `gross_development_value`, `costs` as decimal amounts,
  `developer_profit`. Describe each cost in the accompanying evidence/narrative.
- `cost_approach`: `area`, `area_unit`, `cost_rate`, optional `other_costs` and
  `depreciation`. Identify land and other constituent costs explicitly.

The result contains version, currency and rows with the exact inputs and computed
result. Keep it as working provenance and include its schedules in the Word
report. The indication is not automatically the valuer's conclusion.
