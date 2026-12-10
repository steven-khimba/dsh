# Data ownership

## Native iPhone sign-in

The gateway owns native device sessions in its existing `sessions` table. The
device identity belongs to one user and survives access and refresh credential
rotation. The row refers to the currently selected organisation. Gateway reads
recheck active membership and the native pilot allowlist. The browser cookie
middleware accepts only browser session rows.

The gateway stores only credential hashes and an encrypted rotation response.
Use of the previous credential is limited to the original request and a
60-second window. Maintenance clears expired recovery metadata. Device sessions
expire after 30 days without refresh or 90 days from creation, whichever comes
first. Revocation deletes the session. The signed-in app stores its credential
pair and pending refresh request ID in one installation-local Keychain item.

The gateway's existing `oauth_states` holds short-lived purpose-scoped provider
attempts and app exchange codes. The existing `login_identities` owns the
verified provider/issuer/subject mapping and sealed Apple revocation credentials.
The approved `login_identities_ios_rebuild` helper exists only during the
identity migration. Existing Google identities and user relationships are
preserved. [Table approval](TABLE-APPROVALS.md#2026-11-17--native-ios-login-identity-migration)

The account owner stores the native AI disclosure version and acceptance time
in the existing `user_preferences` row. The version covers the configured model
and processor. Native prompt admission requires a current acceptance. The
native app can revoke it without altering the user's appearance preference or
browser permissions. Workspace prompt authority and idempotency stay in the
existing private workspace receipt stores. The durable native request ID
retains the original client UUID with a namespace that identifies native
requests when a run is resumed.

The native chat composer keeps one unsent new-chat draft per user, organisation
and private workspace in the existing encrypted device draft store. It has the
same 30-day retention and account purge as other native drafts. After the
workspace owner confirms the journalled creation, the app moves the text into
the confirmed conversation’s draft slot without replacing another saved draft.
The creation journal keeps its original request available until the transfer
is confirmed. No server chat record stores the provisional text.

## Native chat activity

The private workspace owns chat activity as part of its existing conversation
events. Native rows derive their identity from the conversation and the
recorded action sequence. Hosted web request counts are stored as bounded
metadata on the assistant event that observed them. They follow the same
workspace access, retention and deletion rules as that conversation. Existing
events remain readable without a migration or backfill.

## Workspace voice and always-saved transcripts

The authorised user’s private workspace owns the live voice session. Its
temporary Harness session can read an authorised source conversation and the
current property or instruction binding. This association confers no access to
CRM or other records. The model gateway and each owning service recheck access
as required by their existing contracts.

Raw audio, the temporary turn journal and unconfirmed handoffs are process-local.
Raw audio is never written to saved chat, workspace files, prompt receipts,
checkpoints, traces or search. Ending capture allows an already admitted task to
drain while the workspace and its authority remain live. A confirmed business
action is retained by its existing owner, using that owner’s normal record,
revision and recovery rules. A reviewed To-Do draft is a normal To-Do once staff
save it. The draft carries no conversation message reference.

A caller's explicit request to start a valuation or a supported saved research or
draft task is stored as a typed brief in an ordinary private workspace conversation.
It uses the usual session, event and prompt receipt stores and follows conversation
access, deletion and retention. The workspace records the admission before waiting
for the runtime. An expiring Durable Object recovery entry contains only conversation,
request and authority references and retry state. It rechecks the bound authority
before it submits the same request ID to Harness. Transcription has no separate
per-call opt-in (see below). The saved brief includes the details needed
for the requested work. No recording is retained. The draft conversation can read
authorised facts and produce private artefacts. CRM and other connected services
remain authoritative for their records and changes. This adds no table or backfill.

When a user starts live voice in an organisation where it is enabled and
after accepting the current AI disclosure, the workspace owner always writes
the provider's completed user and assistant transcription segments
asynchronously into a distinct ordinary private conversation in the existing
`office_sessions` and `office_events` store; there is no per-call transcription
opt-in or opt-out. This write does not block audio playback. The session
records whether capture completed or was incomplete; an interrupted segment
is also marked incomplete. If live voice is disabled for the organisation or
the current AI disclosure has not been accepted, no live voice session starts
and no transcript is created. When the caller asks about earlier chats or calls,
the workspace owner can return bounded excerpts from the caller's private saved
conversations to the live voice model. A spoken reference such as “my last call”
selects the history to look up. Reads require the current live voice lease and
use the existing message and result projection. The lookup adds no persistent
cross-chat index, excludes in-progress transcripts and shares no raw audio or
internal tool data. Follow-up reads are fenced to the current call and workspace.

The private workspace also owns the bounded transcript recovery journal. Its
entries contain a transcript conversation ID, a due time and a retry state in
the existing Durable Object storage. Recovery removes entries when the capture
has ended and archive work is scheduled, when the conversation is unavailable,
or when the workspace is deleted.

The transcript conversation is visible in the user's normal private history and
can be read or deleted there. Conversation deletion removes its local events and
trace archive; workspace deletion removes all of them. Where `TRACE_ARCHIVE` is
configured, the transcript uses the same private EU archive and deletion fences
as other private conversations. No raw audio is archived. Transcript completion
is persisted before workspace runtime shutdown. If process loss still abandons a
bounded capture, a later live voice call can convert its stored segments into an
incomplete conversation once it is older than the maximum call and drain window.
Recovery records an explicit reason and never represents the capture as complete.

Voice can use the existing workspace storage for the saved transcript and bounded coordination metadata,
such as a quota or a content-free operation receipt. Any such state is scoped to
the workspace principal, expires with its coordination purpose and contains no
recording, model prompt or tool payload. No schema migration or new table is
introduced. Provider processing and retention are governed by the
deployed speech and reasoning projects, separately from Reagent storage.

An opted-in valuation Live Activity is bounded coordination metadata in the
same private workspace owner. It contains the ActivityKit push token, activity
identifier, native device-session hash, saved valuation conversation reference,
last published generic state and an eight-hour expiry. The saved valuation
events remain the only job truth. The owner rechecks the native session and
agency membership before each APNs update, publishes no property or client
facts, and removes revoked, expired and terminal registrations. This adds no
database table or independent valuation record. A stopped activity also leaves
a bounded ten-minute cancellation receipt in the same owner so a late token
registration cannot restart it; the receipt contains no push token.

## RoomPlan valuation evidence

The iPhone holds the captured room in memory until staff review and save it.
Export uses a protected temporary file, which is removed after the app reads it.
The private workspace verifies the reviewed CRM revision and atomically binds
the new conversation to that property using its existing conversation store.
Retries recover the same conversation, and the iPhone rechecks the revision
before upload and draft persistence.
The private workspace then owns the USDZ as an ordinary user-uploaded source
artefact, using existing file quotas, versioning and deletion. The encrypted
Chat draft records that exact file's identity, version and digest alongside
the CRM property ID, source revision and indicative measurements. The scan
is evidence for staff review. CRM remains authoritative for property facts
and formal valuation records. This flow uses existing file and draft stores.

## Disposable document previews

Document previews are read-only derivatives of existing private workspace,
CRM and Marketing files. Each preview retains its source owner, identity,
version and digest; it is never an editable document master or a shared CRM
document. The gateway checks current source access on every status and page
request, including cache hits. Rendering does not grant access or approval.

Page images and temporary conversion state belong to the requesting user's
organisation-scoped runtime. They live outside workspace file synchronisation
and checkpointing, expire after one hour and may be evicted earlier to bound
disk use. Runtime loss simply requires regeneration. No new database table,
retained business document or persistent preview index is introduced.

Native To-Do source inspection checks the stored task reference and revision
against the owner before and after loading the linked record. A private file
link resolves metadata for its exact ready artifact in the requesting user's
workspace. The preview and download still require that artifact's version,
digest and byte count. Source inspection creates no new persistence.

## Authority

The email plugin owns its recipient address book in the organisation-scoped
private workspace runtime. It learns correspondents from inbox listing and
message reads. These addresses are for recipient suggestions without creating
CRM People identities or associations. Its SQLite file keeps contacts, an import
marker and per-source cursor state together. It imports any legacy address book
once and leaves the JSON source in place. The hosted account is the fictional
demo inbox. The hosted Email panel offers inbox and draft features, while
address-book management and directory sync are outside the hosted integration.
The file lives outside hosted workspace checkpoints and is discarded when the
container is destroyed.
See [the three approved tables](TABLE-APPROVALS.md#2026-11-21--private-email-address-book).

DSH owns model usage accounting in the existing D1 database. `model_usage`
remains the organisation-wide daily request counter that enforces the
configured model request limit. `model_usage_user_daily` records per-member
daily aggregates for the administrator Usage report: admitted requests,
uncached input, output, cache read/write and reasoning tokens. The reserved
`user_id` value `system` represents automation that runs without an acting
member, such as a CRM bridge call. Rows contain no prompt, response, tool
payload, credential or CRM record, are isolated to one organisation, are
readable only by its owners and administrators, and are pruned after 400 days.
It has no relationship to property or People records.
See [the approval](TABLE-APPROVALS.md#2026-12-08--per-user-model-usage-aggregates).

Agency valuation learning is bounded organisation-scoped configuration in the
existing `estate_settings` record. It contains general interview, drafting,
organisation and presentation rules, short feedback summaries, trial outcomes
and reversible policy history. It must not contain client or valuer identities,
property facts, valuation amounts, comparable evidence, source documents or a
second editable valuation or property master. CRM remains authoritative for
linked property identity and facts. A linked valuation must obtain current
authorised CRM data. An unlinked valuation uses supplied evidence and the
valuer’s answers for that instruction. Its inputs, provenance and report live in
the existing private workspace as working artefacts. They neither establish a
CRM identity nor create a second editable property master. Both paths require
the valuer to confirm their professional assumptions and conclusion before
finalisation.

The Full CRM prospect view uses CRM enquiries, including received property details
as source evidence and optional links to the confirmed property and instruction.
Staff explicitly share from a private draft. The CRM owns formal valuation cases
and version records in its existing record storage, and signed PDF bytes in its
existing document storage. A case can start with an off-file subject. Version
snapshots preserve the identity and facts relied on at submission, including the
property revision when linked. Review and issue are direct staff actions bound
to an exact version. CRM authorises each case and report read for the assigned
valuer, reviewer or agency owner/administrator. Private chat drafts and working
files stay with the originating workspace. Private workspace key-value storage
holds the case-to-session reference and short-lived prospect handoff; CRM
rechecks case access before either flow retrieves shared facts.

New prospect and valuation-case forms keep one tab-scoped recovery receipt before
dispatching a CRM create. The browser receipt is coordination state, not a copy
of the prospect, valuation or property: it contains only the user, organisation
and operation scope, the CRM idempotency key, a SHA-256 digest of the canonical
request and recovery timestamps. Raw contact details, addresses, Eircodes and
form values are not written to browser storage. The receipt lives in
`sessionStorage` until CRM returns a confirmed response, the user explicitly
confirms that they checked CRM and clears it, or the browser session ends. Its
automatic retry window is 30 days; an older, corrupt or clock-inconsistent
receipt fails closed for review instead of issuing a new create. CRM remains the
authoritative record and idempotency owner. This introduces no database table or
editable master.

The Property Services Regulatory Authority publishes the Residential Property
Price Register. DSH holds a shared, read-only copy of its public national
download in the existing R2 files bucket under `property-price-register/`.
County/year and Eircode routing-key files support local comparable searches,
subject address lookup and exact transaction checks. A daily refresh publishes a new snapshot pointer
after all files have been stored, so a failed refresh leaves the previous
snapshot available. The daily job prunes unreferenced files older than 14 days
and protects the superseded copy during publication. Valuation drafts cite
the source and snapshot date. The snapshot contains no CRM or client data
and introduces no database table.

DSH owns the shared `eircode_address_cache` in the existing D1 database. Each
normalised Eircode identifies one current address from an exact,
unambiguous source match. The lookup also reads imported address records from
the CRO company register, schools, Garda stations, the planning register,
building-control notices and applications, OpenStreetMap, Benefacts, Daft,
Tailte Éireann's commercial valuation register, commercial leases, health and
fire services, professional practice directories, council GIS address layers,
Revenue fuel licences, and Fáilte Ireland accommodation and attractions. These are sourced
address evidence, not CRM property records. Import jobs use the stable source
identifiers in `importedEircodeSources` in `apps/gateway/src/eircode-address-cache.ts`.
Each import supplies a source URL, record reference, version, publication
timestamp and any required attribution. Record the source and basis for reuse
with the import. For the Tailte bulk import,
the source timestamp is the acquisition time and each property's valuation
publication date is retained separately in its evidence.
It returns the recorded source, attribution, reference and dates with each
match. Planning and building-control entries identify development sites, and
CRO entries identify registered offices. Imported data can be older than the
current source and is retained until replaced by newer evidence. If the Property Price Register returns no
match, DSH can populate the same row from a compatible set of exact CRO
registered-office records. The CRO lookup sends only the Eircode and stores
the address and company record references. The evidence retains the full
company number list when the displayed reference shows a subset and count.
These entries expire for lookup
after 24 hours and are then reverified. They remain labelled as registered
offices. The row stores source/version and record
references, verification time, register evidence and optional WGS84
coordinates with a source reference. The register supplies no coordinates.
Updates retain the previous 24 address and evidence revisions with timestamps.
Cache reads require the active snapshot for Property Price Register entries.
DSH stores confirmed lookup misses as separate, source-scoped objects in the
existing R2 files bucket, keyed by a hash of the normalised Eircode. Register
misses belong to one snapshot and expire with its files. CRO misses expire
after 24 hours and scheduled maintenance removes them. A miss does not create
an address row or supersede newly imported address evidence.
For CRO entries the publication timestamp tracks the latest register snapshot
used to write or reverify the evidence. The verification timestamp tracks the CRO check. This
keeps a lookup using an older snapshot from overwriting newer evidence. A newer
snapshot can update the row without losing its history. The cache has no CRM
links, user IDs, private conversation data or general web search evidence. The
additive migration creates the table empty and lookups populate it from the
active register. Existing R2 cache entries age out with their snapshots.

Active agency members may contribute generalised feedback and explicitly reviewed
trial outcomes. Owners and administrators use the signed-in account to start
trials, activate rules and control shared policy. A proposal or reported outcome
cannot start, activate or retire a rule. A rule without recorded approval stays
out of effective policy, including after rollback. Report exclusions apply to the
submitting member's contributions within their organisation. Existing exclusions
continue to block the original report references.
Optimistic revisions and operation receipts protect concurrent and retrying
writes. Detailed feedback and receipts expire after 90 days, policy history is
bounded to 20 versions and shortened from the oldest version when the bounded
settings document requires it. Organisation deletion removes the settings
through the existing foreign-key relationship; scheduled maintenance also clears
learning for soft-deleted organisations and prunes expired feedback for idle agencies.
Five distinct submitted positive reports allow an administrator to consider
activation. The counts record submitted observations and require human review.
The `general` property type and section are applicability wildcards for a trial,
while competing trials and replacement history retain their exact stored scope.

Personal To-Do items belong to the individual user's organisation-scoped
workspace. They use the existing metered `office_records` storage and do not
introduce a database table. The To-Do domain owns task identity, ordering,
checklists, private notes, preferences and mutation receipts. Links to CRM,
mail, calendar, files and conversations are references, not copies of their
owners or grants of access; their owners must authorise use. A personal
follow-up does not change a CRM task. Workspace deletion removes these records;
conversation deletion removes its references. UI and agent operations use the
same owner and revision checks.

To-Do mutation and conversation receipts have a 30-day retry window; proactive
change receipts have a seven-day window, and prompt-grant references expire
after one day. The existing workspace scheduler performs bounded cleanup even
when the workspace is idle, with continuation for larger inventories. Session
and workspace deletion remove their associated records. Once a receipt has
been removed, an old UUID cannot be distinguished from a new one; clients must
not automatically retry an uncertain operation beyond its retry window.
The private Workspace Durable Object maintains partial receipt indexes on its
existing `office_records` table for this cleanup; they are not new entities or
database tables, and the upgrade validates their definitions.

CRM is the sole mutable store for property and People records. Property identity,
address, category, price, room counts, confirmed facts and fact proposals belong
to CRM. The plugin calls CRM with the signed-in or persisted job actor and fails
closed if CRM cannot authorise or serve the request. It has no local master or
stale-data fallback. People already follows this boundary.

Engagement mandates and managed lettings belong to the agency's CRM. Mandates
reference CRM parties and instructions and retain the evidence of what was
issued and signed. A tenancy or service-charge calculation is derived from
authorised contractual terms. It cannot change property facts, create a bank
receipt or grant portal access. CRM's supporting ledger owns cash postings and
allocations. The agency's accounting system remains the official books.
An unresolved incoming client credit retains its original bank journal while
staff establish entitlement. A confirmed rent allocation reclassifies the
liability against that same credit. An eligible rent-only correction preserves
the allocation history through linked reversal and replacement journals in one
transaction. The bank credit, bank link and cash balance stay intact.
After evidenced checkout, staff may match a full protected-deposit refund to
one approved external bank debit and the reviewed proof of payment to the
entitled tenant. The refund releases only the original protected liability.
Unresolved disputes and partial or shared entitlements require a separate
review.
Commercial service-charge budgets and year-end schedules use the existing
versioned CRM record store. Each covers one building and accounting period and
references CRM units and tenancy revisions. The agency supplies the approved
basis, liability dates and official-books entries. Two staff members prepare
and freeze the allocations. Each demand references the approved schedule
revision, accounting reference and exact tenant liability. A year-end
correction retains the preceding schedule and demand and records each changed
allocation as a debit or credit for the difference. Commercial charge records
have no power to post a cash entry or change the official books.

The commercial lease diary remains tied to one managed tenancy and its reviewed
letting revision. Staff record reviewed contractual dates and notice windows,
stepped and rent-free periods, assignment and variation effective dates, and
responsibilities for insurance, rates, repairs and VAT. Unresolved clauses go
for manual review. For the initial Commercial Leases
Register return, the diary uses the evidenced date the tenant or their
representative received the Revenue stamp certificate. It tracks the 30-calendar
day default in section 88(1) and (6), and records filing and acknowledgement
dates separately from certificate receipt. Only the exact restricted CRM
document revisions are linked. The diary does not submit returns or calculate
separate rent-review or cessation return dates.
[Section 88](https://revisedacts.lawreform.ie/eli/2011/act/40/section/88/revised/en/html)
[PSRA guidance](https://www.psr.ie/wp-content/uploads/2021/09/Commercial-Leases-Fact-Sheet.pdf)
Released landlord statement versions are immutable derived CRM documents owned
by the existing client matter. Each version freezes its exact completed bank
reconciliation, opening source, rent-charge revisions and typed allocation
references. A correction links to the prior document and never overwrites it.
Website access starts with a separate staff invitation for one exact released
document version and digest, tenancy revision, open client matter, current sole
landlord and registered agency site. The website owns the verified account and
live session. CRM holds immutable invitation and account-claim records in the
existing recovery bucket under the agency and site, with a fifteen-minute claim
window and thirty-day grant. Each view checks the current sole landlord and
statements are superseded through their linked corrections. The website receives
a limited statement projection. The statement workflow requires typed ledger
entries for supported fees, VAT, withholding, deposits and distributions.
Staff repair and inspection cases live in the existing versioned CRM record
store against one managed tenancy. Their due dates, appointment dates and
outcomes form the internal tenancy diary. Staff notes and closure evidence
stay within CRM.
Tenant portal grants belong to CRM and use the website's live site session,
one direct tenant and one current tenancy. CRM shows recorded rent charges
and only the tenant's own repair reports. Recording the end of occupation
persists a durable tenant-access revocation outside the restored CRM store.
Repair quotes and written landlord spending authorisations are immutable CRM
records on that case. They pin the reviewed PDFs, contractor and landlord
contact revisions, and the active signed repairs mandate. Authorisation
identifies one quote, amount ceiling and validity period. Recording it creates
no order, contractor message, invoice or ledger posting.
Check-in inventories and renewal and check-out evidence reminders use the
existing versioned CRM records on the tenancy and reviewed letting. The
inventory preserves item condition and its source PDF. Staff set reminder
dates and close them with reviewed evidence or a cancellation note. Due
reminders appear in Today for agency administrators. This workflow records
evidence and leaves lease terms, occupation and cash to their own workflows.
Reviewed effective-dated changes pin an exact source PDF and tenancy revision.
They retain signed variation and renewal terms, non-contractual occupier events,
and share percentages for the existing named landlords. Reviewed signed rent changes
apply from an exact rent-period boundary. Generated charges link to the applicable
change revision. An ambiguous date, a change within a period or a conflict with an
already recorded charge requires manual review before the schedule can extend.

Residential RTB notice packs reuse the exact CRM letting and saved tenant
receipt deadline. They preserve the reviewed served notice PDF and the rule
version. An administrator can record one external submission and acknowledgement,
with separately checked submission, RTB receipt and acknowledgement dates.
The workflow covers already-served rent review and termination notices. It
keeps notice grounds, landlord classification and exemption review with the
external preparation process. DSH records the filing evidence and copy timing.

Financial closure is a separate, immutable CRM review for an ended,
agency-managed Irish residential tenancy. It binds the recorded end of
occupation to the current ledger revision, the rent periods covered and the
reconciliation references. A closure preserves the shared client matter,
tenancy history and externally evidenced bank return workflows. Arrangements
whose balances or scope cannot be proven from the ledger require reconciliation
in the official books. This includes imported opening receivables and recorded
repair invoices without a linked settlement workflow.
The history leaves contractual party changes to the signed handover and portal
revocation workflows. It does not update cash balances or portal grants.
Reviewed final repair invoices pin the authorised quote, supplier, document,
invoice reference and gross/VAT amounts. They do not create a cash posting.
The iPhone field view reads assigned inspections through the staff session and
current membership generation. It records the inspector's checklist on the
same case revision. CRM retains the outcome and restricts access to the
assignment. Inspection photos are restricted CRM documents attached to the
assigned case. The CRM checks the inspector and membership generation before
upload, listing or download. The iPhone retains only an unconfirmed photo in
file-protected, backup-excluded storage for explicit retry. The saved photo
stays in CRM and the app clears the pending copy after confirmation.
Residential notice deadline drafts pin the managed-tenancy revision, the
reviewed letting correspondence and the applicable rule version. They reuse
CRM's versioned record store. The staff register returns the calculation and
keeps individual receipt references inside CRM. CRM includes the draft
outcome in subject export and removes affected drafts during authorised
erasure and recovery replay.
The registration diary binds the recorded RTB cycle to the same tenancy.
Staff record the deadline checked in the RTB account, the filing date and the
separate date that the reviewed confirmation arrived. This workflow records
external filings in the CRM and includes their references in subject export.
The recorded end of physical occupation is a separate CRM evidence record
against the same tenancy. It ends the scope of new visits and future rent
periods without changing the existing tenancy revision or closing the ledger.
Historical charges and client-money entries remain attached to their original
matter and tenancy.
Deposit disputes and externally evidenced outcomes use the same tenancy
identity and separate reviewed correspondence. The dispute records the
entitlement determined for the disputed portion. The supporting ledger
retains the separate protected deposit and controls any actual movement.
Residential rent review drafts pin market comparables, the reviewed rent
history, and the RTB calculator evidence where the standard review applies.
An unresolved exemption or special tenancy remains a draft for manual review.
The draft is separate from contractual rent and the recorded delivery of a
notice. [RTB rent review guide](https://rtb.ie/renting/guide-to-rent-review-notices/)

Buyer evidence and its review belong to CRM's restricted document and
compliance workflows. A staff evidence request uses the existing versioned CRM
record store and binds one buyer and one purchase requirement or offer.
Receipt references an exact restricted document version. Request completion
records collection only. An assigned reviewer records a purpose-specific
decision against every exact evidence version on that request. Staff see the
operational outcome and next review date. The website checklist omits review
decisions and the staff view omits restricted document references. CRM
includes request metadata in subject exports and removes requests during
authorised subject erasure, including when replaying privacy actions on recovery.
The agency website owns the buyer account and live site session. CRM holds
the binding for one existing evidence request, canonical person, case, site
and verified account. Consumer routes receive only the scoped checklist.
CRM records the agency administrator’s confirmation or dispute against the
exact email on its existing People record. The website session establishes
control of the account email. The portal requires both the current CRM contact
review and the matching live website session. An invitation pins the exact
contact review. CRM records revoked review IDs in its existing recovery bucket
before changing confirmed access, so restoring older People records cannot
renew the revoked grant.
Joint buyer requests each identify one current direct member of the canonical
buyer group. A shared recipient email or an account already bound to another
person in that case cannot establish access.
The existing CRM recovery bucket holds portal claim and revocation markers
outside restored Durable Object state. Preserve these markers for as long
as the corresponding request or account could be restored. Website account
deletion on a CRM-configured website waits for durable account revocation in both
the buyer and shared consumer portal prefixes, including while portal display is
disabled. Sites with prior portal grants keep
`WEBSITE_CONSUMER_PORTAL_REVOCATION_REQUIRED` enabled if they remove gateway
configuration. Deletion waits for confirmation during outages.
The portal and its upload flow are opt-in in CRM and the website. CRM
streams PDFs into a private quarantine prefix in its existing document
bucket and records each upload lease and scan state in the owning request.
The internet-disabled CRM processor checks the exact digest and scans the
PDF before CRM creates a restricted document and records receipt. Expiry
and reconciliation remove abandoned quarantine objects. DSH and the agency
website have no separate evidence store.

Marketing owns agency branding, source materials, transcripts, private drafts,
job state and generated artefacts. These records carry an agency-scoped CRM
property ID and, when derived from facts, the source CRM revision. They are not
editable property masters. An immutable brochure snapshot or historical output
may contain the facts it was generated from.

CRM brochure renders cross this boundary as retained delivery copies, not a
second document master. DSH keeps the submitted source and generated output
objects until CRM has committed its own document and brochure-artifact records,
read back every stored object, and acknowledged the exact agency, job, brochure
and artifact manifest through the private service binding. Only that idempotent
acknowledgement permits DSH to reclaim those copies; an absent or mismatched
acknowledgement fails closed. CRM's pending-delivery marker uses its existing
agency metadata store and is coordination state only. Its append-only history
receipt lets recovery reconstruct a lost pending marker without requeueing work
that CRM already acknowledged. It neither changes the approved brochure nor
blocks its review, history or approval lifecycle.

The property working area is a view of these existing owners, not a persisted
property master. CRM owns instructions, tasks, activity, operational records and
shared CRM documents. An instruction is identified by its CRM ID and belongs to
one CRM property; property-wide material is explicitly identified as such.
CRM validates that relationship and applies agency and role authorisation for
every read and mutation. Existing marketing history without a verified instruction
remains property-wide history; it must not be assigned by inference.

Private conversations and their property/instruction associations belong to the
individual user's organisation-scoped runtime. An association is a reference to
CRM identities, not authority to access those records; current CRM authorisation
is required when using the context. Associating an existing conversation does not
rewrite or share its earlier messages. Shared notes and documents are separate,
explicitly approved CRM records, and survive deletion of the private conversation.
Publication records exact source bytes and identity and does not make private
runtime storage available to other agency members.

Pending valuation questions and submitted answers belong to the originating
private conversation. The runtime derives which pending questions carry
valuation tool restrictions from that conversation’s existing event log.
It uses the session projection cache for replay and follows session retention.

Visualization cards are derived private conversation artefacts owned by that
same individual organisation-scoped runtime. Their HTML, image bytes and patch
manifests are stored under the runtime's private visualization directory and
checkpointed through the existing workspace artefact service as internal
`visualization` objects. They are not user documents, CRM records or shared
property materials. The account Files view excludes them, while conversation
replay and the visualization tool may read them. Workspace deletion removes them
with the existing workspace artefacts; no database table is introduced.

The mock calendar belongs to that same individual organisation-scoped workspace.
Its synthetic events are stored in the existing Workspace Durable Object
key-value store; no database table or provider record is created. Its readable
source list and each source's read-only flag are a server-managed preset for that
private user and organisation workspace, not mutable event data. Persisted legacy
source metadata is reconciled to that preset without changing event revisions.
The authenticated account UI and hosted-agent `calendar_*` tools call the same
Workspace owner and enforce the same source access. Events use revision
compare-and-swap for update and deletion, list queries require a bounded range,
and the store has an explicit 20-event limit. Workspace deletion removes the mock
calendar key before deletion is reported complete.

Mock source labels are presentation fixtures, not proof of a Google or Microsoft
connection and not authority to access either provider. A future connected-calendar
adapter may use provider sharing settings as its underlying authority, but its
effective access must be the stricter of provider permission and the DSH per-user
preset. The preset is an allowlist/filter, never a provider permission grant.
Connected support must also retain CRM appointment confirmation boundaries; this
mock owner must not become a fallback or second master for real provider events.

The agency email address directory is organisation-scoped configuration owned by
DSH's existing `estate_settings` record. It stores only stable menu IDs, display
labels and email addresses. It contains no credentials, grants, provider mailbox
identity or message data, and its presence does not claim that a mailbox is
connected. Active agency members may read the directory for navigation; only the
agency owner may replace it. Provider connections and mailbox access remain under
their existing owners and authorisation checks.

Consumer website public configuration belongs to CRM's existing, credential-bound
website source. It contains only bounded public identity, social links, office
details and opening hours, and explicitly reviewed team profiles for that site;
it does not derive from DSH users or
memberships, the operational mailbox directory, CRM People, or CRM client
organisations. The website's staff editor is the owner/admin review surface;
DSH forwards its exact-site, revision-bound, explicitly confirmed writes to CRM
without storing a copy. A public team profile has a public-only identifier and may refer
only to an office already present in the same public configuration. It never
stores or exposes a private DSH user identifier. CRM applies agency isolation,
compare-and-swap and audit metadata. Public reads use the same site credential as
the catalogue and return only the validated public projection. DSH stores no copy
and declares no CRM-owned schema column.

Roll out new public fields to every strict reader before enabling writes. Once a
new field is saved, rollback must retain compatible CRM, DSH gateway and consumer
readers; older parsers reject the stored fields. Restoring code alone does not
rewrite the JSON configuration held in the CRM directory.

Website request-routing defaults are private agency/site-scoped CRM metadata.
CRM verifies the selected user against active agency membership, applies the
current default to new enquiries once, and retains the assignment on retries.
DSH exposes owner/admin settings and shows assignments in the existing inbox.
The values are included in validated CRM recovery exports and never appear in the
public website configuration. Property records and status remain CRM-owned.

Consumer website editorial pages belong to DSH Marketing. The
`estate_website_pages` record owns only agency/site-scoped page identity, type,
slug, revision and the current published-version pointer;
`estate_website_page_versions` stores immutable structured content versions.
Creating a draft appends a version and publishing moves the revision-guarded
parent pointer after an explicit owner/admin confirmation. Public reads first
validate the existing CRM site credential and then return only the pointed
version for that exact site. Neither table stores property facts, consumer
accounts, private DSH membership data or a fallback copy of CRM records.

About, Buying and Services can store `fixed-v1` template copy in the same
immutable version JSON. The website owns the layout and its links. Legacy
section versions stay readable for public rendering and staff conversion.
On enabled sites the website's staff editor uses Reagent's scoped editorial
surface. Its private reads and writes require a live Reagent session, current
owner/admin role and a matching CRM site. The website stores no editorial
records.

Page slugs are unique within their CRM site, so one agency may use the same slug
on separate sites. The approved one-shot helper
`estate_website_pages_site_scope_migration` temporarily stages the existing page
identities and immutable version rows while that constraint is rebuilt. It keeps
the same DSH Marketing owner, preserves raw content, publication pointers and
relationships, and is removed in the same atomic D1 batch. It is not a durable
entity or an additional editorial store.

Consumer News articles use the same owner and version boundary with
`page_type='standard'` and a dedicated strict News content shape. Drafts remain
private until a revision-bound owner/admin publication moves the published
pointer. Public index and detail reads validate the CRM site credential first
and project only the selected published version. This first slice is plain text;
it stores no external media URL or untracked editorial object.

Consumer News hero images are private DSH Marketing objects inventoried in
`estate_website_media`. A News version may hold only an organisation-scoped
`ready` media ID and its contextual alt text; it never stores an R2 key or an
external URL. DSH owns upload, validation, quota reservation and retryable
deletion. Public delivery validates the CRM site and the exact currently
published News reference before reading the private object. Staff uploads use
the same Reagent media service. The private preview checks the exact saved News
version and its cover reference.

The two fixed legal pages may additionally store one reviewed contact email and
a unique, bounded selection of the fixed `dpc-raise-concern`, `psra-register`
and `psra-complaints` resource identifiers in their existing version
`content_json`. The consumer website owns the corresponding official labels and
destinations. DSH accepts no arbitrary legal-resource URL, label or HTML, and
News and other fixed pages cannot carry this field.

The private trace archive is a derived, immutable copy of new runtime activity.
It carries the organisation, workspace and session identities of its source, but
it does not make the conversation shared or create another editable conversation
master. Final provider requests may include revision-bound CRM context that was
actually supplied to the model; those historical request bytes are evidence of
the run, not current CRM facts. The individual workspace owner remains the data
owner. Session and workspace deletion must remove the corresponding trace archive
before deletion is reported complete.

CRM's property-marketing commands operate on existing canonical crm_records.
Recognised facts update the typed record; additional facts retain provenance in
its material claims. Review/proposal metadata uses the existing CRM metadata
facility. No replacement property or People table is introduced.

Staff under People is a read-only view of the existing account directory. DSH's
`users` owns signed-in user identity, name and email; `memberships` owns their
active organisation access and role. `/api/crm/staff` retains its People access,
current agency and release checks. This is not a CRM contact record, and no
user-to-contact link is inferred. Phone is currently unrecorded in that owner
and is returned as null. No new persistence, schema or migration is introduced.

## Changes and concurrency

Canonical mutations use CRM revision compare-and-swap and CRM idempotency receipts.
Catalogue edits immediately affect marketing reads. A changed canonical revision
invalidates the earlier fact confirmation and makes derived campaigns stale.

Social video campaigns are a strict content variant of the existing
`estate_campaigns` and `estate_campaign_files` records: the `social_video`
discriminator in `content_json` separates them from ordinary marketing packs for
version history, approval eligibility and pagination, and rows without the
discriminator remain ordinary packs. Video MP4s and cover JPEGs are ordinary
campaign artefacts; internal narration audio, alignment timing and the render
manifest are committed artefacts that public file routes reject explicitly
rather than hide. Provisional renders live under attempt-scoped R2 keys until
the job's publication batch commits them; uncommitted objects are deleted
through the existing deletion queue. Organisation coordination state (one
active generation lease, rolling daily generation and narration-character
counters, output reservations and narration checkpoints) is coordination-only
state in the existing `ESTATE_JOBS` Durable Object under
`social-video-org:<organisationId>` identities. No table, second property
master or provider credential in the browser or container is introduced.

Local artefact approval records a review of a specific property revision. It does
not approve or update the canonical property. Rendering, approval, preview and
download check CRM's current revision and confirmation; a concurrent later edit
can make an artefact stale. CRM calls and D1 writes are not one atomic transaction.
Do not imply otherwise or treat local artefact state as canonical authority.

## Schema permission and enforcement

Any new table requires explicit user approval under
[TABLE-APPROVALS.md](TABLE-APPROVALS.md), including temporary migration helpers
and tables in the CRM repository. Ownership classification is not approval.

The repository check first checks the explicit table-permission register, then the
ownership inventory. The ownership guard forbids recreating `estate_properties`,
writing it, or referencing it from runtime source. Removed migration-only table
names are denied explicitly and cannot be restored through an approval entry.

These checks are release safeguards, not proof against arbitrary computed SQL or
semantic duplication inside an existing generic table. Reviewers must trace every
entity change to its owning service and inspect altered columns, APIs and payloads.
Do not change an inventory or approval register merely to clear a failed build.

Known enforcement blind spots, by design: the table-permission check executes
`db/schema.sql` in SQLite and compares the tables it really creates with the
scanner output, so the canonical schema cannot hide a declaration from the
scanner. Everything else is pattern-matched source text: DDL assembled at
runtime beyond the reviewed dynamic declarations, anything under `dist/` or
`node_modules/`, and tables created by the external CRM
service are invisible to the general scanner. A targeted test checks the
`dsh-email` declarations against their scoped approval. A reviewer must still
verify that each quoted approval is a real user instruction for the exact table
name and purpose.

`db/schema.sql` is the only DSH-owned D1 schema source. Fresh DSH installs do not
run a cutover sequence. Existing D1 databases must match that schema for every
DSH-owned table, column, constraint, index and trigger before deployment. The
deployment verifier also rejects unexpected columns, indexes and triggers attached
to those tables and always rejects the retired `estate_properties` master.

CRM shares the same D1 database for its agency directory, release approvals,
provider coordination and recovery metadata. Its `db/0001_crm_directory.sql`
explicitly targets the existing DSH D1 database, and its
`scripts/deployment-config.mjs` derives the database binding from DSH's deployment
settings. Those additional objects and the existing migration registry are owned
and evolved by CRM's migrations, not by DSH's schema or deploy verifier. DSH must
not delete them, copy their declarations into its own schema, or infer that an
object is invalid solely because it is absent from `db/schema.sql`. This documents
existing shared storage; it approves no new table or migration operation.

Private workspace Durable Object storage retains supported historical
data through additive, idempotent upgrades; it must not require conversation deletion.
The workspace metadata quota records its accounting version in existing Durable
Object key-value storage alongside the SQL counter. The version is committed
with the recalculated counter and removed on workspace deletion.

The approved one-shot production campaign constraint operation uses
`estate_campaigns_rebuild`, `estate_campaign_files_rebuild` and
`estate_campaign_approvals_rebuild` only while copying the corresponding existing
DSH Marketing child records. The helpers preserve the same owner, CRM property
reference and parent-child relationships. They are renamed to the canonical table
names in the same D1 batch, so they introduce no durable entity or second owner.

Private trace archives belong to the individual organisation-scoped runtime. R2 archives are derived historical snapshots, retained until session/workspace deletion. Archive cursors and request outbox use existing Durable Object key-value storage; no tables are introduced.
