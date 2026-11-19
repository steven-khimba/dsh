# Irish property valuation report blueprint

This is a de-identified structural starting point, distilled from a supplied commercial valuation and expanded for other property classes. It is not a source of facts, legal wording, a valuation conclusion or a fixed page design.

## Document sequence

1. **Covering letter** — recipient, client reference, property or portfolio identity, report date, enclosure wording and named signatory. Use singular or plural consistently. The builder accepts plain text or `{date, addressee, subject, body, closing, signatory, signatory_title}`.
2. **Title page** — centred report title in a grey band, with the subject property, client, date and draft status below or in the title. Use the supplied report's restrained serif typography and put the report body on the following page.
3. **Instruction and scope** — client and addressee, intended use, reliance, responsible valuer, conflicts and disclosures, terms of engagement, interest, basis and separate report, inspection and valuation dates.
4. **Inspection, location and description** — inspection extent, investigations and sources. Record the exact property address, Eircode, county, boundaries and relevant local context. Describe the accommodation, measurements, condition, services and other material facts with their sources. Keep confirmed CRM identity and revision in private provenance when linked.
5. **Tenure, planning and risk** — interest and occupation, title, applicable leases and outgoings, planning and building-control evidence and condition. Describe material assumptions and limits.
6. **Valuation conclusion and review** — amount in figures and words, basis, interest, valuation date, currency, tax treatment and the valuer's confirmed review and signatory details. Label any supplied provisional amount clearly in a draft.
7. **Appendix 1 when evidence is available** — verified sources and market evidence, evidence status, selected methods, adjustments, calculation schedules, reconciliation, sensitivity and concise standards references.
8. **Assumptions and limitations appendix** — material assumptions, agreed exclusions and restrictions tailored to the work performed.
9. **Photographs appendix when authorised images are supplied** — identification images and dated captions with their sources. Attach maps and further source schedules where material and permitted.

## Fidelity and correction rules

- Preserve the supplied example's useful sequence and formal tone, but improve navigation, typography, evidence tables, analysis and source transparency.
- Remove accidental blank pages and large unexplained gaps. Use deliberate section breaks and stable named styles rather than direct formatting.
- Do not reproduce personal author metadata, source photographs or case facts in the bundled template. For a real instruction, an authorised historical report or photograph may be reused only after confirming current property identity, evidence date, relevance and reuse rights. Label its provenance, age and limitations; never carry it into a later report automatically.
- Validate one asset versus multiple assets and county across the filename, letter, title, body and appendices.
- Use separate inspection, valuation and report dates. A desktop investigation does not become a physical inspection because a date is present.
- Avoid “today's date”; print the confirmed valuation date.
- State what was inspected, tested, verified or assumed. Do not include a generic exclusion that contradicts work performed.
- Include a map disclaimer only when a map is attached and its permitted purpose is known.
- The 2025 RICS reordering places bases of value in VPS 2, not VPS 4. Reverify the live edition instead of copying the source example's reference.
- The report conclusion must be traceable to its displayed evidence and analysis. A value-per-area quotient calculated from a supplied conclusion is only a diagnostic.

## Word quality gate

Use A4 unless the instruction requires otherwise. Render and inspect every page. Check title hierarchy, body readability, repeated table headings, cell padding, image resolution, captions, page breaks, signature space and appendices. Remove hidden comments, tracked changes and unrelated document properties from a final report. Never shrink text merely to force the source pagination.

The builder's final gate also requires `property.interest`; `inspection.type` equal to `physical`, `desktop` or `external`; non-empty evidence; a valid calculation schedule; `valuation.methodology_confirmed: true`; `valuation.material_assumptions_confirmed: true`; and every listed assumption confirmed. Missing or invalid fields produce a clearly labelled draft rather than a final report.
