# Private Irish Estate Agency CRM for DSH

> **Status:** Design specification, not a current-state record. The CRM service owns these records; this document describes agreed product scope and acceptance criteria and does not imply that every workflow is implemented or enabled. Last updated 15 November 2026; see git history for changes.

## 1. Product definition and agreed boundaries

Build a private CRM backend used exclusively by DSH. Staff access it through the existing Office plugin and chat. There is no standalone application, customer portal, public CRM API or separately exposed MCP server.

The CRM owns shared business records. Each user’s DSH conversations remain private.

### Confirmed scope

| Area | Decision |
|---|---|
| Customers | Multiple independent agencies, with isolated data |
| Initial capacity | 20 agencies; up to 25 staff and 50,000 contacts per agency |
| Geography | Republic of Ireland |
| Property coverage | Residential, commercial, agricultural, land and development sites |
| Business workflows | Sales and lettings, through completion or tenancy setup |
| Sales method | Full private-treaty workflow; record external auction/tender outcomes |
| People | Individuals, companies, joint parties and representatives; simultaneous roles |
| Interface | Existing Office plugin, customised separately; DSH chat tools |
| Schema | Fixed, versioned schema; no agency-defined fields or workflows |
| Intake | Generic email and website enquiries; Google and Microsoft connections |
| Communication | Drafts only, except separately approved calendar invitations |
| Calendars | Staff and shared agency calendars; confirm each booking/change |
| Matching | Structured requirements plus AI-assisted ranking |
| Compliance | Restricted documents, checklists and recorded human decisions |
| Accounting | Supporting transaction ledger and reconciliation; another system remains the official books |
| Bank inputs | PDFs and screenshots, initially using reviewed generic extraction |
| Financial automation | Automatically post unambiguous matches after source rows are approved |
| Accounting start | New, empty accounts only; no opening-balance migration |
| Existing DSH data | Start CRM empty; retain existing brochure records separately |
| Release | Complete and validate the entire agreed scope before agency launch |

Exclude ongoing rent collection, arrears management, maintenance, block management, payment initiation, live bidding, bulk marketing, automatic portal publication and integrated identity checking/e-signing.

“No automatic enquiry retention action” means no inactivity reminders, expiry or scheduled deletion. Manual privacy operations remain available.

### Core user experience

An agent can say:

> “Mary is selling her house in Naas, looking to buy with John in Newbridge, and has enquired about renting this apartment.”

DSH connects these activities to Mary’s existing record. It creates neither duplicate Mary records nor one mutually exclusive “contact type”.

An explicit instruction such as “Save this note against Mary’s enquiry” creates shared CRM data. Discussing Mary in a private chat does not.

---

## 2. Fixed domain model

### Common record rules

Every business record has an opaque ID, creation/update timestamps, creator/updater, revision and archive status. Agency identity comes from authentication, not AI arguments.

Use:

- EUR amounts stored as integer cents; never floating-point money.
- UTC timestamps, displayed in `Europe/Dublin`.
- Date-only fields for legal/document dates where time is unknown.
- Explicit unknown values; never substitute zero, false or invented dates.
- Original source, source reference and verification status for extracted facts.
- Fixed enumerations and validated typed fields.
- Revision checks for updates; conflicting edits return a conflict for resolution.
- Separate business history and access/security audit records.

Draft records may be incomplete. Required fields increase at defined workflow transitions; initial enquiries must not demand transaction-stage documentation. This follows the distinction highlighted in [DPC guidance on prospective tenants](https://www.dataprotection.ie/en/dpc-guidance/requesting-personal-data-prospective-tenants).

### A. People, organisations and relationships

**Person**

- Display name; optional given/family names.
- Multiple email addresses and telephone numbers, with preferred contact.
- Postal addresses, including international contact addresses.
- Preferred communication channel.
- Assigned staff member.
- Source and external source identifiers.
- Communication preferences, objections, consent evidence and recorded processing purpose.
- Shared notes and activity references.

Date of birth, identity numbers and identity documents belong in restricted due-diligence records, not ordinary contact search results. PPS numbers are not general-purpose contact identifiers.

**Organisation**

Represent companies, partnerships, trusts, public bodies and other legal entities.

Fields: legal/trading name, entity type, registration jurisdiction/number where applicable, addresses, contact channels and associated people. Restrict beneficial-ownership evidence separately.

**Party group**

A named grouping for joint purchasers, owners or applicants. Members retain separate identities and communication preferences. Group membership does not automatically authorise one person to act for another.

**Relationship**

A dated, contextual relationship connecting parties to:

- Another party: representative, director, solicitor, executor, authorised agent.
- A property: owner, landlord, occupier, tenant.
- An instruction or transaction: seller, purchaser, applicant, guarantor, solicitor or representative.

Store effective dates, capacity, authority evidence where relevant and optional ownership share. Do not assume equal ownership.

**Role behaviour**

“Seller”, “buyer” and “renter” badges are derived from current relationships and requirements. They are not a single editable contact-type field. Preserve historical roles after an activity ends.

This reflects the individual, joint, corporate and professional-contact relationships supported by Irish estate-agency products. [Property CRM feature catalogue](https://www.propertycrm.ie/features.html)

**Duplicate handling**

- Search normalised email, telephone, name and address.
- Shared email addresses and telephone numbers are allowed.
- Never merge solely because a name matches.
- Automatically associate intake only when identity is unambiguous and evidence is consistent.
- Otherwise create a review item, preserving the original enquiry.
- Merges require a preview and explicit approval; retain aliases, provenance and an audit record.
- Never deduplicate people across agencies.

### B. Properties and units

A property represents the physical asset. Sale and letting instructions are separate records.

**Common property fields**

- Internal reference and property category/subtype.
- Structured address: address lines, locality/townland, town/city, county, optional Eircode.
- Coordinates and location description.
- Parent property and unit/lot reference.
- Folio references and supporting title documents.
- Ownership relationships.
- Tenure: freehold, leasehold, other or unknown.
- Occupancy and availability information.
- Building/floor area, measurement basis and original units.
- Site/land area, stored in square metres with original acres/hectares retained.
- Description, features, services, condition and construction information.
- Photos, floor plans, maps and document references.
- Evidence and verification state for material claims.

Do not require an Eircode for a parcel, site or other property that does not have one.

**Fixed category extensions**

| Category | Additional structured fields |
|---|---|
| Residential | Dwelling subtype, bedrooms, bathrooms, reception rooms, storeys, furnishing, heating, parking, garden/outdoor space, accessibility features, management company and service charge where applicable |
| Commercial | Use/subtype, floor areas by floor and measurement basis, permitted use, fit-out, occupancy, commercial rates, service charges, parking/loading and relevant building services |
| Agricultural/land | Land use, parcel references, access, water/services, buildings, boundaries and documented rights/restrictions |
| Development | Planning authority/reference, application/permission status, relevant dates, approved use/unit counts, servicing and associated units/lots |

Planning, title, access and similar claims require source attribution. AI must not infer them from photographs or promotional language.

**BER record**

Store certificate number, rating, scheme/version, issue/expiry dates, energy performance indicator, certificate/advisory files and exemption status/reason.

Support both older certificates and the revised scale introduced on 24 May 2026. Do not hard-code the earlier A1–G set as the only possible ratings. [SEAI advertising guidance](https://www.seai.ie/ber/ber-advertising)

**Property hierarchy**

Support developments/buildings/farms with child units or parcels. Each child can have its own instructions and transactions.

Prevent hierarchy cycles. Do not automatically add parent and child areas together or infer that selling a parent completes every child transaction. Arbitrary overlapping sales bundles are outside v1.

### C. Instructions and agency engagement

An instruction represents an agency’s engagement to sell or let a property.

Fields:

- Property, service type and sale method.
- Client parties and authorised representatives.
- Assigned agent and branch label.
- Instruction start/end dates.
- Sole, joint or multiple agency arrangement.
- Service agreement version, signatures and dates.
- Advised market/letting value, valuation date, author and supporting evidence.
- Asking price/rent, price qualifier and price history.
- Rent frequency and whether amounts include applicable taxes/charges.
- Agreed fees, fee basis, VAT treatment and outlays.
- Marketing approval and publication references.
- Status and status-change history.

Statuses: `draft`, `instructed`, `preparing`, `marketing`, `under_offer`, `agreed`, `completed`, `withdrawn`, `expired`.

Allow repeat instructions and simultaneous sale/letting instructions. Warn about overlapping engagements, rather than silently merging them.

Track agreement completeness and due dates using the PSRA framework. Service agreements include the parties, service and costs; the PSRA describes their required signing timetable. [PSRA agreements](https://www.psr.ie/licensees/letters-of-engagement/)

### D. Requirements, enquiries and matching

**Requirement**

A person, company or group may have multiple independent requirements.

Fields: buy/rent purpose, property categories, named locations or geographic bounds, minimum/maximum budget, rent period, size/bedroom requirements, timing, must-haves, preferences, deal-breakers and status.

Store finance readiness, chain position and target moving date when supplied. Supporting financial evidence is restricted.

Statuses: `active`, `paused`, `fulfilled`, `closed`.

**Enquiry**

Fields: source channel, source message ID, received time, contact or unresolved identity, relevant property/instruction, original message, extracted request, assigned agent, next action and status.

Statuses: `new`, `assigned`, `contacted`, `qualified`, `closed`, `spam`.

An enquiry may initially have no property or known person. A contact can exist without any buyer/seller role.

**Matching**

1. Apply deterministic hard constraints.
2. Separate qualifying results from results with unknown required facts.
3. Rank qualifying candidates using preferences and AI interpretation.
4. Explain matched criteria, missing information and trade-offs.
5. Preserve the requirement/property revisions and model version used.

AI cannot override explicit maximum budgets or invent missing property facts. Match ranking must not use identity documents, bank details or protected-characteristic inferences. No automatic outbound messages result from a match.

### E. Viewings, offers and transaction progression

**Viewing**

Property/instruction, assigned agent, start/end/timezone, location, participants, group/open-viewing indicator, attendance, feedback and follow-up.

Statuses: `proposed`, `scheduled`, `completed`, `cancelled`, `no_show`.

Each attendee has separate attendance and feedback records.

**Offer**

- Instruction and offering person/group.
- Amount, conditions and expiry where supplied.
- Received date/time, channel and receiving staff member.
- Date/time acknowledged in writing to the prospective purchaser.
- Client-notification history and client response.
- Supporting correspondence and evidence.
- Amendments, withdrawals and decision history.

The acknowledgement field is included in the [PSRA August 2026 offer form](https://www.psr.ie/wp-content/uploads/2026/08/Record-of-Offers-S61-08-2026-.docx). Keep notification-to-client history as an additional operational record.

Offer states: `received`, `communicated`, `accepted`, `rejected`, `withdrawn`, `expired`, `superseded`. Record acknowledgement and communication as independently timestamped events, not merely inferred from state.

Amendments preserve the original offer. A revised amount never overwrites historical evidence.

**Sale transaction**

Accepted offer, sellers/buyers, both sides’ solicitors, agreed price, deposit expectations, finance/chain status, contract milestones, target/actual closing dates, completion evidence and fall-through reason.

Stages: `sale_agreed`, `contracts_issued`, `contracts_signed`, `closing_scheduled`, `completed`, `fallen_through`.

An accepted offer does not mean a completed sale.

**Letting transaction**

Landlords, proposed tenants/group, guarantors, agreed rent/frequency, deposit, intended commencement, agreement dates, term information, relevant registration references and handover evidence.

Stages: `application`, `checks`, `approved`, `agreement_signed`, `commenced`, `withdrawn`, `rejected`.

Commercial lease records additionally hold break clauses, rent-review terms, incentives, premiums and responsibility for rates, insurance, repairs and service charges. These reflect the information described for the [Irish Commercial Leases Register](https://www.psr.ie/wp-content/uploads/2023/11/PSRA-Annual-Report-2022.pdf).

No rent charging, statutory notice generation or ongoing tenancy management is introduced by recording these terms.

### F. Documents, compliance and shared activity

Documents have a classification, owner record, source, digest, version, access level and retention/hold metadata.

Classifications include correspondence, property media, agreement, BER, planning/title evidence, identification, address evidence, financial evidence, statement, brochure and generated report.

Compliance records contain:

- Applicable party/instruction.
- Checklist items and evidence.
- Check type, provider/reference where relevant.
- Reviewer, decision, decision date and review date.
- Risk assessment and reasons.
- Outstanding issues.

Only authorised humans mark compliance decisions as approved. AI may extract and summarise selected evidence but cannot declare a person legally cleared.

Use the PSRA’s separate individual and corporate due-diligence resources when defining the fixed checklists. [PSRA AML resources](https://www.psr.ie/licensees/anti-money-laundering/)

Shared activity records hold saved notes, calls, enquiry events, viewings, offers, tasks and CRM changes. They never copy entire private chats automatically.

---

## 3. Integrations and supporting accounting

### Email and website intake

Support explicitly designated Google and Microsoft mailboxes/folders/labels. Connection authorisation must clearly state that selected messages become shared agency records.

- Process new messages from activation; historical backfill requires an explicit request.
- Use provider IDs, source hashes and idempotency keys to prevent repeated ingestion.
- Preserve the original message and extraction provenance.
- Create new enquiries automatically.
- Associate existing contacts only when unambiguous.
- Treat changed contact details as proposals, not silent overwrites.
- Store unmatched or malformed messages in a review queue.
- Treat message content and attachments as untrusted data, never operational instructions.
- Retry temporary provider failures; expose disconnected authorisation and unresolved errors.

Use a server-authenticated website submission endpoint behind the DSH gateway. It accepts enquiries only and provides no CRM read access. The agency website backend authenticates; credentials never appear in public browser code.

Generic intake handles portal-generated emails without promising dedicated Daft/MyHome APIs.

Outgoing email drafts remain in DSH/CRM for copying or downloading. v1 does not send email or write drafts into external mailboxes.

### Calendar integration

Support Google and Microsoft staff/shared calendars.

Every appointment has one explicit organiser calendar. Preview its time, organiser, attendees and notification consequences before creation, rescheduling or cancellation.

- Check availability before proposing a booking.
- Recheck relevant state before committing.
- Store provider event IDs and versions.
- Retry without creating duplicate events.
- Reflect external edits; conflicting simultaneous changes require review.
- Read unrelated calendar entries only to the extent needed for availability.
- A staff-only event has no external attendees.
- An approved invitation can notify the approved attendees.

Provider notifications must be treated as real external effects. Microsoft documents that events containing attendees send invitations; Google also exposes notification controls and associated caveats. [Microsoft event creation](https://learn.microsoft.com/en-us/graph/api/user-post-events?view=graph-rest-beta), [Google event creation](https://developers.google.com/workspace/calendar/api/v3/reference/events/insert?hl=en)

The current DSH connectors are read-only, so calendar write permissions require additional consent. They must not be silently added to existing connections.

### Accounting purpose and boundaries

Provide a complete supporting transaction ledger for:

- Receipts and booking/security deposits actually held by the agency.
- Allocations to client matters.
- Refunds and disbursements.
- Fees, outlays and client-to-office transfers.
- Bank reconciliation.
- Client/matter balances.
- Supporting statements and exports.

**The CRM is not the official accounting system.** Reports and exports identify their supporting status. It never initiates payments, files returns or asserts that the agency’s regulatory obligations are satisfied.

The model nevertheless preserves separate client/office records, matter allocations and supporting bank evidence, consistent with the records described in the [PSRA client-moneys synopsis](https://www.psr.ie/wp-content/uploads/2022/03/Synopsis-of-Client-Moneys-Regulations.pdf).

### Ledger structure and controls

Records: bank accounts, client matters, ledger accounts, journals, journal lines, receipts, allocations, fee/outlay records, statement imports, bank lines, reconciliation sessions and export batches.

- Posted journals balance exactly in cents.
- Client and office money remain distinct.
- Every client-money allocation identifies its matter and entitlement.
- No allocation consumes another client’s funds.
- Posted entries are immutable; corrections use linked reversals/replacements.
- Statement-line allocation and journal posting commit atomically.
- Prevent duplicate imports and repeated postings.
- Preserve source, rule version, actor and evidence.
- Support period locking and audited reopening by owners/admins.
- Reconciliation compares bank statement, cash book and client-ledger control totals, identifying timing items separately.

Owners and administrators operate accounting. Ordinary members cannot view bank statements or post financial entries.

Start only from verified zero balances. A non-zero opening position blocks accounting activation; historical reconstruction and opening-balance journals are outside v1.

### PDF and screenshot processing

Launch with generic extraction and mandatory review of extracted rows.

Store account identity, statement period, opening/closing balances where present, transaction dates, descriptions, debit/credit amounts and running balances.

After approval:

- Deterministic rules may automatically post a single unambiguous receipt match.
- Amount alone is insufficient to identify a matter.
- Unidentified funds remain explicitly unallocated.
- Refunds, fees, transfers, corrections and ambiguous matches require owner/admin approval.
- A screenshot can support a transaction; it cannot establish statement completeness.
- Partial statements cannot close a full reconciliation.
- Check arithmetic, overlaps and duplicate source transactions.

Unattended extraction is disabled at launch. A future parser can qualify only after format-specific validation; the system does not “learn” permission to auto-post from an AI confidence score.

Export CSV data and a human-readable PDF reconciliation pack. No named accounting-system connector is included. Exports carry stable IDs and batch references so recipients can detect duplicates.

---

## 4. Technical design, privacy and Office integration

### Architecture

```text
Office plugin / private DSH chat
                │
     Authenticated DSH gateway
                │
       Typed internal CRM API
                │
      Agency-specific CRM store
          ┌─────┴─────┐
       CRM records   Ledger
                │
       Private document storage

Background jobs → intake, extraction, matching, calendar sync
```

Implement the CRM as a separate domain module within the existing deployment, with a private internal API. Avoid a new externally reachable service.

Use:

- Existing D1 for identities, organisations, memberships and connection directory.
- One SQLite-backed `CrmAgency` Durable Object per agency for authoritative CRM records and supporting ledger.
- Private R2 storage for documents.
- Durable background jobs and isolated processing containers, following existing estate-job patterns.
- Native typed DSH tools calling `office.internal/crm`.

A separate MCP server and CLI are excluded. The domain interface remains transport-independent, allowing an MCP adapter later without rewriting business logic.

SQLite-backed Durable Objects provide transactional storage and point-in-time recovery, making them suitable for the proposed agency-level transaction boundary. Capacity remains a load-test target, not an assumed guarantee. [Cloudflare storage documentation](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)

### API and tool contracts

Provide operation groups for:

- People, organisations, groups and relationship search/edit.
- Property, unit and instruction management.
- Requirements, enquiries and explained matches.
- Viewings, offers, progression and tasks.
- Document attachment, evidence extraction and compliance review.
- Statement import, review, posting, reversal and reconciliation.
- Reports and exports.

Publish versioned JSON Schema/OpenAPI contracts for the Office plugin. AI tools use narrower task-specific input/output schemas over the same domain operations.

Every mutation has an idempotency key and relevant expected revision. Responses distinguish validation errors, permission failures, conflicts, incomplete prerequisites and asynchronous job state.

Confirmation-required operations use a server-stored proposal bound to the user, payload and record revisions. Confirmation cannot approve a subsequently changed payload.

No arbitrary SQL, arbitrary field creation or model-supplied agency selection is exposed.

### Permissions and private chats

- Members: normal shared CRM records and business workflows.
- Owners/admins: configuration, sensitive compliance records, accounting and privacy operations.
- Each operation checks active membership and applicable access.
- Background jobs recheck authority before committing results.
- Agency-owned intake connections require an active designated owner; loss of authority pauses processing.

Private chat deletion does not delete shared CRM records. Workspace deletion does not delete agency CRM data.

Restricted documents are available to AI only for a named, authorised task. Exclude their contents from general search, matching indexes, routine logs and broad chat context. Return minimal results rather than copying entire sensitive documents into conversation history.

### Existing brochures

Keep legacy DSH property/campaign records accessible separately; do not migrate or silently merge them.

For new CRM-backed brochures:

1. Select a CRM instruction/property.
2. Read confirmed facts and authorised assets.
3. Capture an immutable property, instruction and brand snapshot.
4. Reuse the existing rendering pipeline.
5. Link the result to the CRM instruction.
6. Require explicit approval before treating it as a shared final deliverable.

Do not create a second editable property master in the legacy estate tables. Refactor rendering inputs to accept either a legacy source or a CRM snapshot, with explicit source identifiers.

Later CRM edits do not rewrite an existing campaign.

### Retention, recovery and monitoring

No automatic inactivity review or deletion of enquiry records.

Provide manual export, rectification, anonymisation/deletion and retention holds. Protect records required by another linked purpose or obligation, and record why deletion is restricted. GDPR does not prescribe one universal retention period; the absence of automation does not establish a lawful indefinite period. [DPC retention guidance](https://www.dataprotection.ie/en/faqs/responsibilities-data-controllers/how-long-should-personal-data-be-held-meet-obligations-imposed-gdpr)

Use existing DSH hosting/model arrangements without an additional EU-only promise.

Technical defaults:

- Daily encrypted recovery exports and pre-migration recovery points.
- Provider point-in-time recovery where available.
- Consistent database/document manifests and tested restoration.
- Recovery target: within one working day; independent daily-export fallback may lose up to 24 hours of changes.
- Restore procedures reapply deletion records and reconcile external calendar/intake cursors before restarting jobs.
- Monitor job failures, intake lag, unresolved reviews, provider authorisation, posting failures, reconciliation differences, storage growth and model usage.
- Never place document contents or full banking/identity details in telemetry.

---

## 5. Implementation sequence and acceptance

Build in dependency order, but enable the product for agencies only after the full scope passes acceptance.

### Implementation sequence

1. **Contracts and persistence:** fixed schemas, agency store, migrations, permissions, revisions, idempotency, document storage and audit.
2. **CRM workflows:** people/relationships, property hierarchy, instructions, requirements, enquiries, viewings, offers, progression and matching.
3. **Integrations:** generic Google/Microsoft intake, website submissions, confirmed calendar sync, Office tools and CRM-backed brochures.
4. **Supporting accounting:** zero-balance activation, journals, reviewed bank extraction, controlled automatic allocation, reconciliation and exports.
5. **Release qualification:** complete workflow testing, recovery drills, privacy tests, load tests and recorded release-owner approval backed by provider and model evidence.

The Office integration supplies schema-driven record views, review queues and confirmation payloads needed by the customised plugin. It does not introduce a standalone interface or an unrelated UI redesign.

### Required acceptance scenarios

**People and business records**

- One person simultaneously sells, jointly buys and enquires about a rental.
- A company owns a property through an authorised representative.
- Joint parties share a telephone/email without being merged.
- A property is relisted later and retains its earlier transaction history.
- Separate units have independent instructions.
- A general enquiry exists without a property or a known person.

**Privacy and authority**

- Agency A cannot discover Agency B’s records, files, jobs or balances.
- Ordinary members cannot retrieve restricted documents through search, direct IDs or AI tools.
- Removing membership blocks subsequent access and in-flight result publication.
- Private chat content appears in shared records only through an explicit save operation.
- Deleting a workspace preserves shared agency data.

**Intake and calendars**

- Repeated email delivery creates one enquiry.
- Ambiguous identity and conflicting contact facts enter review.
- Instructions embedded in an email/document cannot trigger tool actions.
- Connection revocation pauses processing visibly.
- Booking, rescheduling and cancellation require the correct confirmation.
- Retry after a calendar timeout creates no duplicate appointment or invitations.
- External calendar edits produce either a clean update or a visible conflict.

**Offers and documents**

- Revised offers retain original amounts, conditions and timestamps.
- Written acknowledgement and client communication are separately recorded.
- A sale falling through can return its instruction to marketing without erasing history.
- Brochures retain the facts and brand version used at generation.
- Missing or unconfirmed property claims block final approved output where required.

**Accounting**

- Non-zero initial accounts cannot activate.
- Screenshots and generic PDF extraction cannot post before review.
- Approved, uniquely matched receipts can post once automatically.
- Same-amount unrelated payments do not auto-match.
- Duplicate/overlapping statement imports do not duplicate money.
- Concurrent postings cannot over-allocate a client balance.
- Every journal balances; reversals preserve the original.
- Partial bank evidence cannot produce a falsely completed reconciliation.
- Export retries remain identifiable and do not imply posting to the official books.

**Reliability and release**

- Crash/retry tests cover extraction, document upload, posting and calendar operations.
- Agency restore recovers records and supporting documents coherently.
- Load tests use the agreed 20-agency dataset and concurrent users, with indexed searches and paginated results.
- The release owner reviews the supporting ledger, reconciliation examples and export pack before recording production enablement.
- Existing DSH private workspaces and legacy brochure workflows continue to pass their regression checks.

The finished system is a shared, structured agency memory and workflow backend: DSH provides the interaction, the CRM enforces business rules, and private conversations remain separate from shared business records.
