# Valuation interview catalogue

Use the structured companion `question-bank.json` to select and track answers. This catalogue explains why each group exists and gives the complete human-readable prompt set. Questions marked **core** must be resolved or recorded as an explicit limitation before a report is final. **Conditional** questions apply only when their `applies when` condition is true. **Optional** questions improve the report but do not block it unless the valuer makes them material.

Ask in short groups, starting with identity, scope and material contradictions. Carry forward every accepted answer and supplied identifier. Preserve an Eircode used in an unsuccessful CRM search. Use an unambiguous address resolved from the Eircode for the working draft and record its source. Ask about identity only where the available evidence conflicts or the missing detail blocks the work. Pre-fill other answers from current authorised CRM facts and source evidence. Keep each prompt to one coherent decision or related fact group and omit sign-off questions that do not affect a requested working draft. Never turn an unanswered prompt into an assumption automatically.

## Assignment and authority

- `assignment.client` **core** — What is the client's full legal name and contact address?
- `assignment.addressee` **core** — Who is the report addressed to, and is that person different from the client?
- `assignment.instructor` **core** — Who instructed the valuation and what evidence records the instruction?
- `assignment.asset_count` **core** — Is this one property, a portfolio or multiple interests in one property? List each asset or interest.
- `assignment.purpose` **core** — What is the valuation's intended use?
- `assignment.reliance` **core** — Who may rely on it, who may receive it without reliance, and are third-party reliance terms required?
- `assignment.terms` **core** — Where are the agreed terms of engagement and are there amendments or scope restrictions?
- `assignment.basis` **core** — What basis or bases of value are instructed, and are they appropriate to the purpose?
- `assignment.currency_tax` **core** — What currency applies and should the conclusion be stated inclusive or exclusive of VAT or other transaction taxes?
- `assignment.dates` **core** — Confirm the inspection date, valuation date and report date separately.
- `assignment.retrospective` **conditional** — Is this retrospective, prospective or current, and what evidence cut-off follows from that date?
- `assignment.conflicts` **core** — What conflict, previous involvement, independence, objectivity or disclosure checks were completed?
- `assignment.valuer` **core** — Who is the responsible valuer, what are their qualifications and competence for this asset and market, and who will sign?
- `assignment.standards` **core** — Which current standards, national guidance and agreed departures apply as at the valuation date?
- `assignment.confidentiality` **optional** — Are there confidentiality, publication or disclosure restrictions beyond the normal terms?

## Identity and consistency

- `identity.crm` **conditional** — What is the canonical CRM property ID and current fact revision?
- `identity.address` **core** — What exact address, Eircode, county and property name should appear throughout?
- `identity.title` **core** — What folio, title, lease or other unique interest reference identifies what is valued?
- `identity.boundary` **core** — What map or plan defines the site or unit boundary, and is it suitable only for identification?
- `identity.current_use` **core** — What is the current use, occupier or trading status, and is it lawful and continuing at the valuation date?
- `identity.consistency` **core** — Do the instruction, filenames, title evidence, CRM record and supplied reports agree on county, address, asset count and interest?
- `identity.portfolio` **conditional** — For a portfolio, are values required individually, in aggregate, or both, and are there lotting or interdependency assumptions?

## Inspection and information

- `inspection.type` **core** — Was there a physical inspection, external-only inspection, reinspection or desktop investigation?
- `inspection.date_person` **core** — On what date and by whom was the inspection or desktop investigation completed?
- `inspection.extent` **core** — Which land, buildings, units and internal areas were inspected, and what was inaccessible?
- `inspection.conditions` **conditional** — Were occupation, weather, stored goods, safety restrictions or other conditions material to the inspection?
- `inspection.reliance` **core** — Which facts came from observation, measurement, client documents, CRM, third parties or public research?
- `inspection.measurement` **core** — Who measured the property, when, under which measurement basis, and was the measurement checked?
- `inspection.surveys` **core** — Were structural, environmental, services or other specialist surveys undertaken or supplied?
- `inspection.photos` **optional** — Which photographs may be included, who owns them, when were they taken and what does each show?
- `inspection.changes` **conditional** — For a revaluation without reinspection, what material changes since the earlier inspection were investigated?

## Location and market setting

- `location.context` **core** — What settlement, neighbourhood or rural context is material to this property?
- `location.access` **core** — What road, rail, public transport, pedestrian, agricultural or service access is evidenced and relevant?
- `location.catchment` **conditional** — What population, customer, employment or occupier catchment is relevant, and what is the dated source?
- `location.amenities` **conditional** — Which nearby services, centres, schools or amenities materially affect this property type?
- `location.development` **conditional** — What committed infrastructure, housing, commercial supply or planned development was knowable at the valuation date?
- `location.adverse` **core** — Are there flooding, contamination, noise, access, neighbouring-use, vacancy, oversupply or other location risks?
- `location.market` **core** — What market segment, geography and evidence period are appropriate for comparable selection?

## Site, buildings and accommodation

- `property.type` **core** — Which property class and subtype applies: residential, new homes, commercial, farm, stud farm, development land or a mixed asset?
- `property.site_area` **core** — What is the site or land area, unit, measurement source and degree of verification?
- `property.floor_area` **conditional** — What floor areas apply by floor and use, in which units and measurement standard?
- `property.construction` **core** — What are the construction form, approximate age, extension history and principal materials?
- `property.accommodation` **core** — What accommodation, buildings, rooms or operational areas are included?
- `property.condition` **core** — What condition, disrepair, obsolescence, defects or deferred maintenance was observed or reported?
- `property.access_parking` **conditional** — What access, parking, yard, loading, circulation or rights serve the property?
- `property.fixtures` **conditional** — Which fixtures, plant, machinery, trade equipment, contents or tenant improvements are included or excluded?
- `property.services` **core** — Which water, drainage, electricity, gas, heating, telecoms and other services are connected, and were they tested?
- `property.energy` **conditional** — What BER or other energy and sustainability evidence exists, who supplied or verified it, and does it materially affect marketability or value? A BER alone does not evidence heating, renewable-energy equipment, construction, condition, operating costs or value.
- `property.accessibility` **optional** — Are accessibility constraints or adaptations material?
- `property.hazards` **core** — Is there evidence of asbestos, pyrite, mica, radon, contamination, invasive species, flooding or other hazards?
- `property.highest_best_use` **core** — What existing or alternative use is physically possible, legally permissible and financially feasible, based on evidence?

## Tenure, occupation and outgoings

- `tenure.interest` **core** — Is the interest freehold, long leasehold, occupational leasehold or another interest, and what documents support it?
- `tenure.title_matters` **core** — What easements, wayleaves, rights, covenants, encumbrances, mortgages or restrictions may affect value?
- `tenure.possession` **core** — Is the valuation with vacant possession, subject to occupation, or under another possession assumption?
- `tenure.lease` **conditional** — Who are the parties, what are the commencement, expiry, term, passing rent, review, break, repair, insurance, assignment and user terms?
- `tenure.rent_status` **conditional** — Are there arrears, concessions, side letters, turnover rent, incentives, indexation or reviews outstanding?
- `tenure.management` **conditional** — Is there a management company, service charge or estate charge; what is the amount, basis, budget and arrears status?
- `tenure.rates_tax` **conditional** — What commercial rates, LPT, land tax or other recurring property liabilities are evidenced?
- `tenure.agricultural` **conditional** — Are there grazing, conacre, herd, sporting, turbary, commonage, entitlements or agricultural tenancy interests?
- `tenure.portfolio_links` **conditional** — Are assets operationally or legally interdependent, and should that affect lotting or aggregation?

## Planning, building control and statutory matters

- `planning.authority_plan` **core** — Which planning authority, development plan and zoning objective apply at the valuation date?
- `planning.permissions` **core** — What permissions, conditions, exemptions or enforcement records apply, and which statements remain assumptions?
- `planning.use_compliance` **core** — Is the current use authorised, and are extensions or alterations covered by evidence?
- `planning.building_control` **conditional** — What commencement notices, fire-safety, disability-access, completion or building-regulation evidence exists?
- `planning.proposals` **conditional** — Are live applications, permissions, refusals, judicial reviews or nearby proposals material?
- `planning.development_capacity` **conditional** — For development potential, what density, mix, phasing, access, servicing, Part V or other obligations constrain capacity?
- `planning.protected` **conditional** — Is the property protected, in an architectural conservation area or affected by archaeology, habitats or monuments?
- `planning.compulsory` **optional** — Are compulsory purchase, road, utility or statutory acquisition proposals known?

## Property-type branches

- `residential.dwelling` **conditional** — For a dwelling, confirm bedrooms, bathrooms, living accommodation, extensions, outdoor space and tenure-related common areas.
- `residential.condition_issues` **conditional** — Are rent controls, tenancy status, fire safety, defective blocks or apartment-management matters material?
- `newhomes.scheme` **conditional** — For new homes, what units, types, phases, tenure mix, sales status, incentives and remaining infrastructure are included?
- `newhomes.absorption` **conditional** — What sales evidence, release strategy, absorption period, build cost and phasing assumptions are supported?
- `commercial.use` **conditional** — For commercial property, what trading or occupational use, specification, floor split, clear height, loading and fit-out are relevant?
- `commercial.income` **conditional** — What passing and market rent, void, non-recoverable costs, lease events, covenant strength and capital expenditure are evidenced?
- `farm.land` **conditional** — For farms, what land classes, soil, drainage, topography, field layout, access and water supply apply?
- `farm.buildings` **conditional** — What residential, farmyard and agricultural buildings, slurry/storage facilities and condition are included?
- `farm.entitlements` **conditional** — Which Basic Income Support for Sustainability or other scheme entitlements transfer, if any, and are they valued separately?
- `stud.facilities` **conditional** — For stud farms, what yards, stables, gallops, paddocks, breeding or training facilities and specialist improvements are included?
- `development.scheme` **conditional** — For development land, what consented or assumed scheme, net developable area, unit mix and programme are analysed?
- `development.costs` **conditional** — What construction, professional, finance, contingency, infrastructure, levy, tax, sales and profit inputs are supported?
- `development.abnormal` **conditional** — What demolition, remediation, flood, utilities, access, archaeology or other abnormal costs are known or allowed?

## Environmental, sustainability and risk

- `risk.flood` **core** — What flood-map, drainage or historical evidence exists and what investigation limits apply?
- `risk.environmental` **core** — What contamination, former-use, waste, licensing or environmental-report evidence exists?
- `risk.climate_esg` **conditional** — Which climate, energy, retrofit, biodiversity or sustainability factors are material to market participants?
- `risk.insurance` **optional** — Is normal insurance available on ordinary terms, or is an assumption or specialist advice required?
- `risk.marketability` **core** — What factors materially affect saleability, lettability, financeability or the likely marketing period?

## Evidence and valuation analysis

- `evidence.sources` **core** — Which transaction databases, agents, reports, public records and direct confirmations were searched, when and by whom?
- `evidence.comparables` **core** — List each comparable's identity, date, status, price or rent, area, unit rate, interest, source and verification.
- `evidence.asking` **conditional** — Which asking prices or uncompleted deals are used, and how are they distinguished from transactions?
- `evidence.cutoff` **core** — Was each item available and knowable at the valuation date; if later evidence is considered, why and how?
- `evidence.adjustments` **core** — What adjustments are made for time, location, tenure, size, condition, specification, income or development potential, and why?
- `evidence.rejected` **optional** — Which apparently relevant evidence was rejected or given little weight, and why?
- `method.selection` **core** — Which approach and method are selected, and why are they suitable for the asset, basis and available evidence?
- `method.comparable` **conditional** — What adopted unit rate or range follows from the adjusted comparable evidence?
- `method.income` **conditional** — What market rent, term, yield, void, costs, capital expenditure and purchaser's costs support the income valuation?
- `method.dcf` **conditional** — What cash-flow period, growth, vacancy, expenditure, terminal value and discount rate support the DCF?
- `method.residual` **conditional** — What gross development value, programme, costs, finance and developer return support the residual?
- `method.cost` **conditional** — What replacement cost, land value, depreciation and obsolescence inputs support the cost approach?
- `method.sensitivity` **core** — Which inputs are most uncertain and what sensitivity or range should be shown?
- `method.reconciliation` **core** — How are multiple indications reconciled, and what evidence receives the most weight?

## Assumptions, conclusion and appendices

- `assumption.general` **core** — Which matters are evidenced facts, ordinary assumptions, special assumptions or unresolved limitations?
- `assumption.title` **conditional** — If title was not reviewed, what precise title assumption is agreed?
- `assumption.condition_services` **conditional** — What condition or service-operability assumptions are necessary because tests or surveys were not performed?
- `assumption.planning` **conditional** — What planning or building-compliance assumptions remain after the available evidence review?
- `assumption.vacant_possession` **conditional** — Is vacant possession factual or a special assumption, and is it consistent with occupation evidence?
- `assumption.tax_costs` **core** — How are VAT, taxes, acquisition costs, realisation costs and liabilities treated?
- `assumption.disclosure` **core** — Has the client confirmed full disclosure of material information, and what reliance on third parties is stated?
- `conclusion.value` **core** — What amount has the responsible valuer approved, in figures and words, and is it a single amount or apportioned schedule?
- `conclusion.range` **optional** — Is a range or sensitivity required in addition to the reported figure, and how should it be described?
- `conclusion.signoff` **core** — Confirm responsible valuer, signature treatment, qualifications, firm name and report status.
- `appendix.maps` **conditional** — Which maps are attached, what are their sources and permitted purpose?
- `appendix.photos` **conditional** — Which photographs are attached, in what order, with what dates and captions?
- `appendix.documents` **optional** — Which title, lease, planning, BER, survey or other schedules should be appended or cited?
- `appendix.definitions` **core** — Which concise, current basis definitions and standards citations are required?

## Source exclusions and transaction assumptions

- `assignment.covering_letter` **optional** — Is a covering letter required, and what recipient address, subject, salutation, enclosure wording, closing and signatory should it use?
- `inspection.excluded_checks` **core** — Which structural, environmental, services, title and statutory-authority checks were actually performed, supplied by others or excluded? Do the exclusions agree with that work?
- `tenure.mineral_rights` **conditional** — Are mineral or other subsurface rights included in the interest, separately held or excluded, and what evidence supports this?
- `assumption.outgoings` **conditional** — Have outstanding rates, property taxes, management charges and similar liabilities been discharged, or what outstanding amounts and assumptions affect the valuation?
- `assumption.vat_recovery` **conditional** — If VAT recovery is assumed, has the purchaser's registration and entitlement to recover the transaction VAT been confirmed by an appropriate adviser? What limitation applies if it is unknown?
- `evidence.special_terms` **conditional** — Do financing terms, sale-and-leaseback arrangements, connected parties, concessions or a special purchaser affect the observed price or its comparability?

## Final review and feedback

The feedback items are optional follow-ups for an explicit review or revision. Do not append them to the report-delivery message or ask them merely because a draft was generated.

- `review.identity` **core** — Do the letter, title, body, calculations and appendices agree on property identity, county, asset count and interest?
- `review.dates_scope` **core** — Do the inspection, valuation and report dates and investigation scope agree everywhere?
- `review.calculations` **core** — Have inputs, conversions, formulas, rounding, totals and amount-in-words been independently checked?
- `review.unknowns` **core** — Is every material unknown disclosed, resolved or made an agreed assumption rather than filled by inference?
- `review.sources` **core** — Can each material fact and comparable be traced to its source and date?
- `review.layout` **core** — Does every rendered Word page pass visual inspection without blank pages, clipping, broken tables or misleading image placement?
- `feedback.accuracy` **optional** — What fact, analysis or wording was wrong or required correction?
- `feedback.usefulness` **optional** — Which questions, analysis and report sections were most or least useful?
- `feedback.preference` **optional** — Is the requested change specific to this report or a reusable agency preference, and which property types or sections should it affect?
- `feedback.reviewed` **optional** — Was this report explicitly reviewed, and did any applicable trial rule help, have no effect, or cause a correction or quality failure?
- `feedback.learning` **optional** — Should this report be excluded from agency learning?
