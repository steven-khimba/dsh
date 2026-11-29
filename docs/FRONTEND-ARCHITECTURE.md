# Frontend architecture

This document is the contract for the DSH-owned frontend. The rewritten account
frontend is deployed in production; this source contract is not evidence of a
staging release or acceptance. The exposed behaviour recorded in the parity
contract remains the acceptance baseline until feature parity checks and signed-in
staging acceptance in [`FRONTEND-PARITY.md`](FRONTEND-PARITY.md) pass.

## Runtime boundary

The rewrite has one DSH-owned source package and two browser entry points:

| Entry point | Runs in | React | Responsibilities |
| --- | --- | --- | --- |
| Account | The account document and authenticated `/office-panel` frame | Bundled React 19.3.1 | Authentication, invitation/recovery states, the embedded Today/CRM/settings screens, and the narrow workspace bridge |
| Workspace | The `@dsh-office/hosted-office` Cordis client | Harness `react` and `react/jsx-runtime` from its module loader | The single signed-in shell and navigation, native chat, DSH workspace registrations, the schedule main view and the exposed email workbench |

Both outputs are built by the repository's esbuild pipeline. The Worker serves
`dist/frontend`; hashed modules live under the reserved `/office-assets/`
namespace. Stable native theme assets and existing brochure fonts live in
`apps/frontend/public`. Intermediate workspace factories and build metadata remain outside
the published tree in `dist/frontend-build`. The build audit rejects retired
entry points, missing document assets and duplicated workspace React/router
code. The old `apps/gateway/public` implementation has been removed. The workspace
output must not contain another React runtime or account router. Shared code is
limited to pure components, types and behaviour that is genuinely common to
both environments.

Harness continues to own chat end to end: conversations, composer, sessions,
streaming, reconnects, cancellation, attachments, tool results, questions and
chat deliverables. DSH code must not project session events, recreate
`remote.mux` or maintain a second chat state machine.

The hosted chat composer offers direct file selection and an optional microphone
recording. Audio stays in browser memory until the user attaches the reviewed
recording through the native file intake. The existing workspace attachment
permission, upload limits and session ownership apply. Slash-prefixed messages
are plain text and `@` references use the native picker.

The temporary live voice pilot adds a separate control in the native
composer. Its same-origin media socket carries captions, audio and reviewed
workflow handoffs. Harness runs the temporary agent inside the authenticated
private workspace. The browser keeps only the current voice state and displays
its output without adding a message to the typed conversation. End voice
releases the microphone and keeps settled results available for review until
the user dismisses them or leaves the view. Stop work cancels unfinished work.
A confirmed handoff continues through the existing owning screen.

## Dependency direction

The frontend is organised into four layers:

```text
entry points -> features -> shared UI
     |             |
     +----------> adapters -> external services
```

- Entry points compose routes, authenticated context and feature screens.
- A feature owns its screens, controller and feature-specific types. It does
  not import another feature's internal implementation.
- Shared UI contains semantic controls and Paper layout only. It has no CRM,
  organisation, session, transport or storage knowledge.
- Adapters are the only frontend modules that use network requests, browser
  storage, cross-frame messages or Harness services. Only the Harness adapter
  may access Cordis or the module loader.

Components render state and invoke actions. Feature controllers own request and
operation state. Adapters own transport details and external validation. Keep
fetched records, private drafts and submitted mutations distinct, and discard a
response after its user, organisation, route or request generation changes.

The account request adapter must bind organisation-scoped requests and validate
the organisation echoed by the response. Existing revision checks,
idempotency receipts, approvals and private-draft behaviour remain authoritative.
An account transport's organisation binding is immutable. After a successful
organisation switch, cancel the old transport's pending work and let the refreshed
profile remount the new scope; never retarget a client still owned by the old UI.
Consequential mutations are not retried unless their existing contract makes
the retry safe.

## Service ownership

Personal To-Do is owned by the individual organisation-scoped workspace. Its
account screen, contextual capture and hosted-agent tools use the same domain
owner; source references retain their existing owners and access checks. Native
Harness continues to own conversations launched from tasks.

[`DATA-OWNERSHIP.md`](DATA-OWNERSHIP.md) remains controlling. CRM is the sole
mutable authority for property and People records. Marketing owns source
materials, campaigns, approvals and generated artefacts. Private conversations
belong to the signed-in user's organisation-scoped runtime.

The frontend adds no canonical entity store, stale CRM fallback or address-based
record matching. A CRM outage fails closed. No database table is part of this
rewrite without the exact approval required by [`TABLE-APPROVALS.md`](TABLE-APPROVALS.md).

Website links owners and admins to Pages, News and public Settings editing on the website.
The tabs use the enabled editorial areas and the operator-configured public
origin. Reagent owns editorial versions and publishing. CRM owns public
configuration and private request routing. Owners and admins edit the public
configuration through the website's staff surface; Reagent Website Settings
retains only private request routing. Staff use Submissions to triage website requests.

Property brochures preview the authenticated CRM PDF inline, using the same PDF
for open and download. The office panel permits same-origin and blob frames for
this viewer; blob previews retain the existing artefact metadata/size validation
and are revoked when replaced or unmounted. Other account documents retain
same-origin-only frames. Brochure approval and generation remain with their
existing service owners and permission gates.

## Integration contracts

### Account and workspace

The account origin is the authentication, invitation/recovery and workspace
launch boundary. After authentication, the workspace is the only top-level
application shell. Account-owned Today, CRM and settings screens run inside its
`/office-panel` frame; they do not render a second signed-in sidebar or mobile
navigation bar.
The account document and native shell include a static, opaque first-paint canvas
before external assets. Validated profile appearance primes embedded frames;
system appearance follows the browser media preference. The account CSP permits
only the exact critical stylesheet hash, which tests verify against both source
and HTML bytes. New native account frames remain invisible until their matching
load event; retained frames stay visible immediately on subsequent tab changes.
 The frame bridge uses a closed set of named messages for
section/destination changes, appearance, sign-out cleanup, property-chat
launch or binding, and an explicitly registered active page-level Back action. The
mobile shell requests only that named action from the selected frame; the account
view retains its existing navigation handler and reports availability. Both sides validate the expected origin and window source
and send to an explicit target origin. It is not a generic RPC transport.

Preserve the established navigation rules: one Properties section,
Connections inside Settings, and conversations through Today and workspace
history. Existing canonical account links must enter the workspace and select
the corresponding embedded destination. Retain the canonical property,
instruction and People deep links. Compatibility links and saved-layout panel
identities must canonicalise into those owned destinations; they must not
restore duplicate panels, routes or shells.

The shell retains visited Office tabs in memory so returning preserves their
document, scroll position and unfinished input. Native conversation lifecycle
remains owned by Harness. Hovering or focusing a sidebar destination may warm
only the read-only Today, Properties, People and Calendar screens; data-saving
mode disables that speculative work. Warming never selects a tab or changes the
workspace URL. Hidden frames cannot steer navigation. Account frames are replaced
when user, organisation or workspace identity changes, and all existing request
authorisation, response identity and revision checks remain in force. This adds
no persistent cache or secondary entity owner.

Panel activity is explicit: the workspace sends a closed, source- and
origin-validated activity message to each embedded account view. CSS visibility
is not used as a substitute because a hidden iframe can still report its
document as visible. The workspace owns the periodic account-context cadence and
requests profile revalidation only from the selected account panel. Hidden
Today and Work screens keep their state but stop their polling and focus work;
a hover-preloaded screen may perform its initial read. Context or identity
changes retain the existing fail-closed session and organisation boundaries.

Properties and People retain their directory while a record is open, including
search, filters, loaded pages and scroll position. Record hover/focus may start a
bounded, short-lived, single-use read prefetch through the organisation-bound
adapter. Writes invalidate those reads. List summaries are read-only previews;
failed CRM reads cannot turn them into an editable fallback. Selected instruction
details retain their property, identity and revision validation before dependent
work controls become available. People contact roles load with the record overview; relationships and shared
notes/activity load when their tab is first opened. Permitted People management actions appear directly as labelled ghost icons
in the record toolbar. People details retain their own back chevron at every width
instead of transferring that action to the shell. Visited tabs retain their workflow state
while hidden so an in-flight mutation cannot lose its result or idempotency key. Privacy receipts remain record-scoped outside the detail view
so clearing redacted personal data does not discard the operation outcome.
People history loads when its record tab is first opened; property history loads
when its overview expander is opened. Both read CRM's permission-checked record
history and retain no local copy. Owners and administrators can search the
organisation audit feed from Settings. These account-only reads are never
registered as workspace AI tools, and field values redacted or expired by CRM
remain hidden in the UI.

Valuation rule review uses the existing Agency settings section for owners and
administrators of estate-enabled organisations. It reads proposals on expansion
and submits explicit policy decisions with the current organisation and revision.

Full CRM agencies can open Prospects and Valuations from Properties. The account
screen uses a scoped CRM adapter for filtered reads and explicit staff actions.
Published report review and issue require the exact CRM case and version revision.
Formal signed reports and history use CRM authorisation on each read. Drafting
launches in the requesting user's private workspace. The optional enquiry prefill
uses an opaque, short-lived handoff and requires an explicit save to share fields.
Prospect and valuation-case creates write a user-, organisation- and
operation-scoped recovery receipt to tab session storage before transport. The
adapter stores only an opaque request digest, CRM idempotency key and timestamps;
it never stores the form payload. Exact remount retries reuse the saved key, while
changed, expired or invalid evidence blocks until the user checks CRM and
explicitly clears the receipt. Updates and signed-report submissions retain their
existing recovery contracts.

Independent screen data must settle independently. Inbox startup does not await
Drafts, Settings connections do not await workspace or team responses, and closed
brochure settings do not fetch their editor data. Calendar requests are keyed by
the actual date interval and selected sources, so selecting another day in an
already loaded interval updates the agenda locally.

### Native shell startup

The build exports the existing pinned Harness web document and its client graph
from the same hosted profile used by the runtime. This changes delivery, not
the frontend, React runtime, navigation or conversation controller. The gateway
serves the document only after validating the workspace grant, account identity,
organisation membership and request origin. Its versioned code assets contain
no customer state and may be cached publicly; the personalised document remains
private and uncached.

Account entry asks the owning Workspace Durable Object to warm its runtime and
issues the launch grant without waiting for native readiness. The Durable Object
owns that background work and coalesces concurrent launches. Native RPC and
WebSocket traffic retain their readiness barrier, authorisation and browser
operation policy. Account-owned screens can render while native stores hydrate;
chat and mutating launches still wait for authoritative state. The export holds
no property, People, account or conversation data. An absent export fails closed
instead of falling back to a blocking native document request.

### Workspace URL state

The workspace records the active Office screen in its `screen` query parameter,
for example `?screen=calendar/week/2026-11-13` or a canonical property/People
record path. Other query parameters and native chat URL state remain owned by
Harness. Returning to a conversation removes only the Office screen parameter.
Refresh and browser history restore authorised routes after native startup and
launch-intent handling; a new explicit server launch takes precedence. Embedded
screen messages update the URL only for the current, trusted active panel.
Calendar routes retain the selected month/week/day and date. No prompts or form
drafts are encoded in navigation URLs, and no browser storage is added.

### Schedules

The native schedule client creates one catalogue manager shared by the main
screen, chat cards, task detail, session actions and sidebar marks. The rewrite
replaces only the `main:schedules` presentation through the existing registration
bridge and consumes the native component's injected hooks and actions. It must
not create another `ctx.remote.schedule` catalogue, subscription or recurrence
engine.

### Email

The current hosted build exposes the mailbox and drafts. Its build deliberately
removes plugin email account configuration, recipient rules and mail-task screens.
The rewrite owns one small email controller and typed adapter for the existing
mailbox and draft endpoints, retaining their request headers, revisions,
attachments, preview/confirmation and uncertain-result handling. An owner-managed
agency address directory in the existing estate settings adds subordinate Email
destinations. Those destinations read Microsoft 365 shared mailboxes through the
signed-in user's existing gateway grant and Exchange permissions; they never use
the fictional hosted mailbox or share another user's Microsoft grant.
Hosted mailbox and draft requests carry the workspace identity captured when
the Email workbench opened. The gateway compares it with the current private
workspace before forwarding requests. Preview attachment links carry the same
workspace identity and retain the runtime's existing preview and attachment checks.
Native Email dialogs release the browser's modal layer while their retained tab
is hidden and restore the existing form when the tab becomes active again.
Native property-chat and private-file dialogs likewise follow their owning
panel or sidebar tab visibility without discarding pending workflow state.

Backend support is not UI scope. In particular, the rewrite must not expose the
hidden account, rules or task actions or substitute the gateway provider API for
the hosted demo workbench.

### Calendar

The Calendar screen is account-owned and runs inside `/office-panel`. Its typed
adapter binds every request to the selected organisation and validates the echoed
organisation response. The authenticated `/api/calendar-mock` route resolves the
signed-in user's private workspace and forwards to its Durable Object; the UI
does not keep a second editable event store. Hosted-agent `calendar_*` tools use
the same internal owner, so UI and agent writes share event revisions and surface
conflicts instead of overwriting one another. The owner returns a server-managed
per-user source preset with a `readOnly` flag. It filters event reads to those
sources and rejects UI or agent creates, updates, moves and deletes that exceed
the same source access.

The current Google and Outlook sources are explicitly synthetic and all events
are mock data. This integration makes no provider call and grants no provider or
CRM permission. A future connected-calendar adapter must preserve the existing
provider scopes and CRM proposal/confirmation rules rather than reusing mock
write authority for real events. Provider sharing and the DSH source preset are
separate controls; effective connected-calendar access is their intersection.

All-day events use timezone-independent calendar dates represented by UTC-midnight
start and exclusive-end boundaries. The UI and hosted-agent tools share that
contract; timed events remain instants. Existing all-day records are not rewritten
or revision-bumped on read. Because older records retained only instants and not
their creating timezone, the UI maps their former local-midnight or end-of-day
values to the authored date when an offset survives, otherwise to the nearest UTC
day boundary. An explicit date edit writes the canonical UTC form.

## Enforcement and release gates

Shared control geometry lives in `apps/frontend/src/styles.css`:
`--control-min-size` (44px), `--control-radius` (8px), and
`--mobile-field-font-size` (16px). Feature styles should use these tokens with
fallbacks when they also render in isolated previews. Compact desktop controls
may differ; mobile actions must retain their touch targets. Checkbox, radio,
range and file inputs are not text fields and do not use the shared field sizing.

`npm run lint:styles` runs with `npm run lint` and therefore `npm run check`.
It checks feature CSS for unscoped generic controls, viewport heights without
dynamic viewport fallbacks, shared token drift and explicitly undersized mobile
buttons. Keep global defaults in the shared stylesheet and scope feature
overrides to their owning component. These static checks do not calculate the
CSS cascade or prove a usable hit area; responsive browser and iOS checks still
cover clipping, keyboard behaviour and safe areas.

Standard TypeScript, ESLint and React Hooks rules enforce code correctness.
DSH-specific lint also detects common event-handler reads of `currentTarget`
after an await; capture the element or values first. This conservative check is
not a substitute for reviewing event lifetimes. Repository checks enforce boundaries:
forbidden layer imports, browser imports of server code, external effects outside
adapters (including IndexedDB, Cache API and BroadcastChannel), Harness access
outside its adapter, React or account-router code in the workspace bundle, and
retired entry points returning to active output.
The navigation policy check audits sidebar registrations and retained panel
redirects against the destinations described above. Changes to those
destinations require a deliberate update to the policy and its tests.

The hosted runtime also needs a reviewed browser-operation policy. It must cover
ordinary RPC, streams, event delivery and shared HTTP actions for browser owner
sessions. Unknown operations stay unavailable. The proof must show that retained
chat still works while representative hidden operations are rejected; a hidden
button or URL-only allowlist is insufficient.

Implementation proceeds only through these gates:

1. Prove both entry points, shared native schedule state, retained chat recovery,
   exposed email behaviour and frame cleanup against the pinned packages.
2. Prove browser-operation enforcement across every relevant dispatch path.
3. Migrate one complete feature at a time and remove its superseded presentation.
4. Make the CRM overlay incapable of restoring retired presentation files.
5. Pass repository checks, browser journeys and signed-in staging acceptance,
   record both deployed artefacts and exercise staging rollback.

Production deployment is outside this rewrite's completion boundary.

## Retired producers

The CRM integration installer now installs service/runtime integration only. Its
former UI installer and its copied account renderers have been deleted. DSH's property adapter still calls the same canonical CRM read and
mutation operations; moving the ownership guard's client source to that adapter
changes no entity owner, identity, relationship, schema or persistence.

The old native Email transform and schedule DOM overlay are removed. The owned
Email workbench and schedule presentation each have one active registration.
Private drafts and voice storage retain their existing IndexedDB names, stores
and retention contracts; there is one typed implementation of each engine.

## Local owning-service qualification

`CRM_REPO_ROOT=/absolute/path/to/crm npm run test:frontend:crm` is an explicit
cross-repository qualification command. It uses the owning CRM's existing local
worker helper, the actual DSH gateway and built frontend, and disposable
synthetic agencies. It is separate from the standalone repository check because
it requires the CRM checkout and its installed development dependencies; no CRM
runtime dependency is added to the product. Outbound service calls are rejected.
It supplements, rather than replaces, signed-in staging acceptance.
