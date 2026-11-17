# Irish property valuation report blueprint

This is a de-identified structural starting point, distilled from a supplied commercial valuation and expanded for other property classes. It is not a source of facts, legal wording, a valuation conclusion or a fixed page design.

## Document sequence

1. **Covering letter** — recipient, client reference, property or portfolio identity, report date, enclosure wording and named signatory. Use singular or plural consistently. The builder accepts plain text or `{date, addressee, subject, body, closing, signatory, signatory_title}`.
2. **Title page** — report type, property identity, instructed client, valuation date and status such as draft or final.
3. **Executive result** — interest valued, basis, valuation date, amount and short statement of the principal assumptions and limitations. Do not put a value here until the valuer confirms it.
4. **Instruction and scope** — client and addressee; intended use; reliance; identity and competence of valuer; conflicts and disclosures; terms of engagement; report, inspection and valuation dates; currency; extent of inspection, investigations and information relied upon.
5. **Property identity and location** — canonical CRM ID and revision in working provenance, address, Eircode, county, folio or map reference where supplied, site boundary, locality, access, transport and material location factors with sources.
6. **Property description** — use, construction, age, accommodation, site and floor areas with measurement basis, condition, access, parking, yards, loading, fixtures, services, BER and photographs. Separate observations from client-supplied facts.
7. **Legal, planning and occupation** — interest valued, title evidence, easements, covenants, leases, rent and reviews, service or management charges, planning history, zoning, building control and statutory matters. Label assumptions clearly.
8. **Market and evidence** — market context relevant to the valuation date; comparable schedule; provenance and evidence date; verification; differences and adjustments; rejected evidence and reasons.
9. **Valuation analysis** — selected approach and rationale; inputs and units; calculations; reconciliation; sensitivity; limitations; agreed assumptions and special assumptions.
10. **Opinion and signature** — confirmed amount in figures and words, currency and VAT/tax basis where applicable, interest, basis and valuation date; signatory and qualifications; report date.
11. **Appendices** — definitions and concise standards citations; calculation schedules; comparable evidence; exclusions and assumptions tailored to work actually performed; maps; photographs and captions; lease or planning summaries; other source schedules.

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
