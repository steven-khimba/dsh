# Frontend parity contract

The exposed UI recorded at the start of this rewrite is the functional baseline.
This table records what must be preserved, what controls its visibility and where
its data is owned. The owned implementation now replaces the retired account
renderers; acceptance remains pending until the evidence requirements below pass.
Local implementation and fixture coverage do not establish signed-in staging parity.

| Surface | Current exposed behaviour | Gate and owner | Owned implementation | Acceptance |
| --- | --- | --- | --- | --- |
| Entry and navigation | Sign-in/invitation states, organisation selection and switching, account menu, sign-out cleanup, responsive workspace navigation and unavailable-record handling; existing account links open the matching workspace destination | Authenticated profile; navigation varies by `agencyExperience`, `crmScope`, estate enablement and People access. Gateway owns account/session context; Harness owns the sole signed-in shell | Harness workspace shell plus embedded `apps/frontend/src/ui/App.tsx` screens | Implemented; staging acceptance pending |
| Today | Agency attention, property work, private continued work and drafts, downloads, and upcoming/recent schedule summaries; sections refresh independently | `agencyExperience`; CRM owns shared records, runtime owns private conversations, Marketing owns derived work | `apps/frontend/src/features/today/` | Implemented; staging acceptance pending |
| To-Do | Private task list, checklists, source capture and conversation launch; Today shows due tasks | Individual organisation-scoped workspace; source owners retain access control | `apps/frontend/src/features/todo/` | Implementation in progress; acceptance pending |
| Work compatibility | General-workspace starters, recent conversations, generated files, new/resume task launches | Shown outside agency experience when no CRM/estate home supersedes it; runtime owns work | `apps/frontend/src/features/work/` | Implemented; staging acceptance pending |
| Properties directory | Search, filters, pagination, creation where enabled, archive state and record deep links. | CRM scope uses CRM; guided estate experience uses the estate workflow. CRM owns property identity and facts. Administrative source imports are documented in `docs/COONAN-CATALOGUE-IMPORT.md` | `apps/frontend/src/features/properties/` | Implemented; staging acceptance pending |
| Property prospects and valuations | Prospects and Valuations inside Properties, including off-file intake, dated follow-up, guided conversion, private drafting and signed report review, issuance and history | Full CRM agency scope. CRM owns shared enquiries, cases, versions and signed files. Case team and agency administrators can read the formal case. DSH drafts remain private to each workspace | `apps/frontend/src/features/properties/` | Local qualification pending |
| Website | Owner/admin links to the site's Pages, News and public Settings editors. Reagent retains private request routing. Staff use the Submissions inbox with assignees. | Website editing and intake settings require owner/admin membership and a CRM-configured site identity. Reagent owns editorial versions and publishing. CRM owns public site configuration, routing and property records. | `apps/frontend/src/features/website/`, `apps/gateway/src/website-pages.ts` and the exact-site CRM settings bridge | Local contract and browser tests. Signed-in production acceptance pending. |
| Property detail | Overview and editable facts, photos and order, source material, instructions, private-chat linking, tasks, enquiries, viewings, offers, transactions, documents, marketing review, brochures, shared notes/activity, record history and permitted archive actions. Staff can create a proposed group/open viewing for the selected instruction in Dublin time, then review and explicitly confirm its booking through a CRM-designated real provider calendar. Owners and administrators separately confirm publishing or removing an eligible scheduled open viewing on the consumer website; publishing attests that anyone may attend without a private invitation | Exact organisation/property authorisation; action gates depend on CRM scope, estate enablement and role. CRM owns records, calendar proposal/confirmation, history and the server-owned public-viewing marker, and revalidates provider authority and publication eligibility; Marketing owns derived outputs. This flow never writes the synthetic DSH Calendar | `apps/frontend/src/features/properties/` | Implemented; staging acceptance pending |
| Guided marketing | Add material, existing voice-note flow when enabled, extraction and fact review, agency-brand analysis/review/activation, campaign composition, preview, retry, approval, download and history; the allowlisted social video tool (durations, curated music, narration, edit, regenerate, approval, download and version history) lives inside this surface | `agencyExperience` and estate settings; voice toggle is admin-only. CRM owns canonical facts; Marketing owns materials and outputs | `apps/frontend/src/features/marketing/` | Implemented; staging acceptance pending |
| People | Person, Organisation and Group directories; search/pagination; create/edit; relationships; activity and record history; merge; archive; owner/admin privacy tools; direct record links | `crmPeopleEnabled` or full CRM scope, with role gates for management/privacy actions. CRM owns People and history | `apps/frontend/src/features/people/` | Implemented; staging acceptance pending |
| Email | Open hosted workbench, select mailbox/folder, list/search/read/mark messages, create/edit/copy/delete drafts, attachments, reply drafts, preview/confirm operations and exposed scheduling/cancellation outcomes; owner-managed agency addresses appear beneath Email and open read-only Microsoft 365 shared inboxes for users with their own delegated access | The installed hosted demo service binds mailbox requests, draft operations and preview attachment links to their private workspace; DSH estate settings own the agency address directory; the existing per-user Microsoft connection and Exchange permissions govern shared mailbox reads | `apps/frontend/src/features/email/`, backed by `dsh-email` 1.1.1 server contracts and the gateway Microsoft Graph adapter | Local qualification pending |
| Staff (authorised expansion, 14 November 2026) | Read-only Staff section under People: active agency users, name, email, phone field and organisation roles; search and retry | Existing People access and agency/release checks; DSH users/memberships own identity and membership roles. Phone is unrecorded and displayed as such; no inferred CRM contact | `apps/frontend/src/features/people/StaffDirectory.tsx` | Local qualification pending |
| Calendar (authorised expansion, 13 November 2026) | Day, week and month views of private mock calendar sources; per-user preset read/write access enforced for UI and AI event tools; future multi-account Google/Outlook integration | Workspace owns synthetic calendar data; no live provider changes | `apps/frontend/src/features/calendar/` | Local qualification pending |
| Scheduled tasks | Account summary/launcher plus native catalogue, create/edit, pause/resume, run, delete/clear ended, destination selection, history and task detail; chat cards and sidebar marks share the catalogue | Model-configured private workspace and schedule access; runtime owns schedules | `packages/hosted-office/src/client/schedule-page.ts` and owned account launcher | Implemented; staging acceptance pending |
| Settings | Organisation switcher; brochure style for CRM owner; agency brand; office logo; admin voice toggle; staff valuation proposal review and rule approval for owners/admins; System/Light/Dark appearance; Google/Microsoft connect/manage/disconnect; CRM audit search for owners/admins; workspace restart; admin invitations/members; conversation deletion; workspace-data deletion | Individual controls use owner/admin, agency, CRM and provider-configuration gates. Valuation decisions use the signed-in account session and revision-checked estate settings. Their existing services remain owners | `apps/frontend/src/features/settings/` | Implemented; staging acceptance pending |
| Retained native chat | New/resumed/property-linked conversations, drafts, send/stream/cancel/reconnect/reload, direct file selection, voice note recording and review before attachment, `@` references, tools, questions and deliverables | Authenticated private workspace; Harness and its controllers own the surface and enforce attachment access | Pinned Harness client and controllers, with the hosted Office voice recording control | Retained; staging pending |
| Temporary live voice | Live speech, captions, interruption, temporary assistant turns and review in owning workflows | Authenticated private workspace, explicit voice pilot and existing workflow access | Hosted Office voice control, authenticated media transport and an in-memory Harness session | Pilot qualification pending |

## Routes and compatibility

Canonical account destinations remain `#today`, `#properties`, `#people`,
`#email`, `#calendar`, `#scheduled`, `#settings`, `#website/pages`, `#website/news`,
`#website/settings` and, for applicable non-agency accounts,
`#work`. When opened at the account origin, these links enter the workspace and
select the corresponding destination; the embedded account frame does not add a
second application shell. Properties support:

- `#properties/:organisation/:property/:section`, where the current sections
  include `overview`, `work`, `documents`, `marketing` and `activity`;
- `#properties/:organisation/:property/instructions/:instruction/:section`;
- `#properties/new` where creation is authorised;
- `#properties/prospects` and `#properties/valuations`, with subordinate `/new`
  and `/:organisation/:record` routes for Full CRM agencies;
- `#properties/prospects/new/:prefill` for a private, short-lived chat handoff
  requiring staff to review and explicitly save the CRM enquiry;
- `#people/:organisation/:record`.

The active screens use only the canonical routes above. Existing links such as
`#files`, `#catalogue` and historical property tab names are canonicalised to
their current destinations. Narrow redirect registrations preserve saved-layout
panel identities without restoring their retired presentation or creating a
second top-level section. The retained native schedule and Email surfaces keep
their current `schedules` and `dsh-email.workbench` identities; those are active
controllers, not compatibility redirects.

Files and Chats are not agency top-level navigation. Current file downloads,
attachments, deliverables and conversation history remain available through
their owned contexts.

Performance changes preserve the capabilities above: directories retain their
state on record navigation; secondary record data is available through explicit
expanders; People archive and merge actions appear directly in its record toolbar; property
private-chat linking remains reachable through More actions. Existing role and
confirmation gates still apply. Background refresh is
limited to the selected account panel, and slow optional data must not block
otherwise usable Inbox, Calendar or Settings content.

## Explicit exclusions

The user explicitly retired the legacy full-CRM Staff review/admin panel on
12 November 2026, choosing "Retire the legacy panel; keep the agreed agency UI".
Its generic proposal confirmations and admin forms are outside this rewrite.

The rewrite does not expose plugin email account configuration, recipient-rule
management or mail-task administration outside the owned Email adapter and
browser policy. Agency owners may maintain the bounded shared-mailbox address
directory; provider credentials and Exchange access remain outside that directory.
It also does not expose plugin management,
model/settings editors or any other latent plugin/backend operation merely
because the installed package implements it.

New navigation and record types beyond the explicitly authorised properties, Calendar and Website workflows, voice capabilities beyond the gated marketing flow, private chat attachments and the temporary live voice pilot, and unapproved CRM or Marketing persistence are outside parity.

## Evidence required to change a status

A row moves from `Pending` only after its current gates, success path, empty and
error states, meaningful mutation conflicts and narrow/mobile behaviour have
been checked against the replacement. Native chat and schedule parity also need
cross-surface checks: schedule mutations must update the shared chat view, and
account identity changes must clear or preserve private drafts according to the
existing contract.

Automated checks establish repeatability. Signed-in staging acceptance remains
required for provider, workspace, frame and real-browser behaviour that fixtures
cannot prove.

## Administrator usage reporting

Owners and administrators have a Settings → Usage section. It reports the
current UTC calendar day, week (Monday start) or month, with a company total and
a separate row per member plus a reserved Automation row. Counts come from the
DSH gateway's organisation-scoped `model_usage_user_daily` aggregates; no prompt,
response, tool payload or CRM property content is exposed. Regular members have
no Usage navigation or API access. This is a DSH-owned accounting surface, not a
Harness plugin; the native chat usage pill remains a separate single-session
view.
