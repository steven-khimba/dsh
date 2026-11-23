# Estate agents plugin

## Property valuations

The bundled `property-valuation` skill prepares Irish valuation reports in chat.
Type `/` in the chat box and select **property-valuation**, or type
`/property-valuation` at the start of your message. Add your instructions and
attach any existing report or evidence before sending. **Start valuation** on a
property prepares the command in its private property conversation. In a general
chat, include the Eircode, address, reference or property name. The skill uses a
supplied Eircode without asking you to confirm the address. It uses a unique
exact CRM match when available. For an off-file property with a missing address,
the workspace's `lookup_eircode` tool searches the local Residential Property
Price Register, imported address sources and the official Companies Registration
Office dataset on a register miss. It saves exact, unambiguous matches in D1 with source
references, verification date and recent changes. CRO matches are labelled as
registered-office addresses. A repeat lookup skips a confirmed miss in the
same register snapshot or a confirmed CRO miss from the last 24 hours. The tool
reports the CRO outcome separately from the register outcome. Local-only
lookups can reuse a fresh CRO cache entry. The skill uses a targeted web search if needed
and keeps web evidence in the individual valuation. Residential comparable research follows the
same local-first order. Address or name searches without an Eircode still use
the CRM property picker.
The skill asks about the facts needed for the requested draft and labels
user-supplied details, including the BER, by source. It saves report sections
together in the private workspace and renders the resulting Word pages for review. Its [question catalogue](../packages/estate-agents/skills/property-valuation/references/question-catalogue.md)
also covers residential, investment, agricultural and development instructions.
Valuation calculations and evidence schedules are included in the editable Word
report. The valuer confirms the methodology, material assumptions and conclusion;
the skill does not create a signed professional opinion independently.

DSH refreshes the local residential register snapshot daily at 07:37 UTC.
Public lookup covers the gap until the first snapshot is available. The
`property_price_register_refresh` Worker log records the snapshot ID and row
count when a refresh completes.

For Full CRM agencies, open **Properties → Prospects** to capture a request,
assign follow-up and convert a qualified prospect into a draft sale or letting
instruction. A prospect can start with an address supplied by the client. Staff
confirm an existing property or explicitly create one during conversion.

Open **Properties → Valuations** for a standalone or prospect-linked engagement.
The assigned valuer files the externally signed PDF, obtains approval from the
assigned reviewer when applicable, and explicitly records issue. An amendment
keeps the earlier report and its audit history. Shared case details and signed
files are available to the assigned case team and agency owners and administrators.

**Start or resume private draft** on a valuation case opens your own conversation.
For an off-file case it uses the supplied subject. From a valuation conversation,
**Save as valuation enquiry** opens a reviewable prospect form. The form can
prefill the currently authorised subject and purpose. Staff edit and explicitly
save the form. The private conversation and its attachments stay in the workspace.

Staff can submit generalised feedback, proposed drafting preferences and trial
outcomes. Owners and administrators review proposals in **Settings → Agency**,
where they can start a trial, disable a rule or approve activation after five
distinct submitted positive reports. Read the counts as self-reported and check
the evidence before activating. Existing active rules and trials without
recorded approval return to pending review. Staff can view approved rules and
exclude their own report contributions from learning. Feedback details expire
after 90 days and up to 20 policy snapshots are retained in the existing agency
settings.

For existing installations, inspect the additive upgrade with
`npm run db:upgrade:valuation-learning -- production` and apply it with `--apply`
before deploying a build that uses the new learning endpoints. The command
captures a D1 recovery bookmark, tolerates a partially completed upgrade, and
verifies the canonical schema. No new table is created. New installations use
the canonical schema directly.

The estate agents plugin adds shared agency properties and versioned marketing campaigns. It is enabled per organisation; private Office conversations and files remain private.

## Agency workflow

1. An owner/admin enables the plugin in Properties.
2. Upload the agency's existing logo, brochures, style guidelines and fonts under Agency brand. The agent proposes a versioned design specification, including observed and proposed rules, conflicts and missing assets.
3. Review the specification and rendered samples. Only an owner/admin can activate a brand version. Later uploads create a proposal rather than replacing the active brand.
4. Create a sale or letting, upload source documents and original property photos, review extracted facts and confirm them.
5. Generate and review a campaign. Any active member can approve a version. Download its PDF, Word and image files for manual publication.

A campaign records its property revision, brand version and approver. Editing inputs does not rewrite historical exports. Missing required information or blocking rendering issues prevent final approval.

If a layout or contrast check blocks rendering, generated copy remains an editable draft. Saving it creates a new version using the current confirmed property facts and active brand, including after an administrator activates a corrected brand specification. Existing versions remain unchanged.

Under **Agency brand → Adjust brand specification**, an administrator can select **Editorial A4** for the sale or letting PDF brochure. Brand analysis can propose it when examples show a repeated branded masthead and photo spreads. It uses the approved brand palette, fonts and logo with a photo-led cover, gallery, property details and up to 24 uploaded floor-plan pages in PDF, PNG or JPEG. The layout requires 210 × 297 mm portrait. The standard template remains the default.

Editorial A4 requires an uploaded logo to fit the top masthead at its approved minimum width and clear space. Adjust those settings in the brand editor if qualification flags the logo. Large packs use smaller preview images and may also use lower-resolution brochure images to keep every page within the output limit.

For property walkthrough recordings, transcribe the audio first and upload the searchable PDF or DOCX under **Properties → Assets → Existing particulars**. Keep the original timestamps in the transcript for fact review. The [voice note intake workflow](../packages/estate-agents/skills/estate-brochure/references/voice-note-intake.md) includes a helper for timestamped JSON transcripts. Confirm the extracted facts and supply property photos, plans and BER evidence separately before preparing the campaign.

## Architecture

- `@dsh-office/estate-agents` registers native navigation through supported UI slots.
- `/api/estate-agents` authenticates active organisation membership for every operation. CRM owns canonical property records; D1 holds marketing workflow records, with assets and exports in R2 under organisation-owned keys.
- `EstateJob` persists jobs and alarm-based recovery. Each job uses an immutable snapshot and a separate `EstateContainer`, without the user's private workspace mount.
- Containers can reach only the internal model broker. Provider keys remain in Worker secrets. The broker rechecks the job, active membership and feature status and consumes the organisation model quota for every model request.
- DeepSeek handles copy; `ESTATE_VISION_MODEL` defaults to `google/gemini-2.5-flash` through OpenRouter for visual inspection. Property claims must come from confirmed facts, not image interpretation or web search.
- Declarative, validated specifications drive deterministic document and graphics rendering. Model-generated code is never executed.

### Property list pagination

`GET /api/estate-agents/properties` accepts `q`, `type`, `category`, `status`, `workflow`, `after` and `limit` (1–200, default 200). CRM applies canonical filters before its ID-ordered cursor and page limit. DSH adds workflow and cover metadata for that page. Responses retain `properties` and include `next`, which is either the continuation cursor or `null`. Reuse the same filters with `after=next`; changing filters starts a new first page.

Workflow filters depend on DSH's marketing records. A request scans at most five CRM pages to fill the requested result count, then returns a continuation even when no matches were found. An empty result with a non-null `next` is not the end of the search. The browser exposes **Load more** or **Continue searching**; the private workspace bridge and `estate_brochure_context` tool also support continuation. No canonical property cache or new database table is introduced.

## Rollout

Deploy CRM's expanded `property.marketing.list` contract (canonical filters and a 200-row maximum) before this DSH gateway change. The previous CRM contract rejects the new arguments; DSH deliberately fails closed rather than falling back to a local property master. Release the updated workspace package/image as well to expose continuation through the brochure context tool.

CRM catalogue and filter queries now use the same binary ID ordering to break equal-timestamp instruction ties. Normal generated lowercase UUIDs retain their ordering; a pre-existing mixed-case non-UUID instruction tie can select a different instruction than the previous locale-dependent comparison.

Run `npm run check` and `npm run test:estate-runtime` before deployment. The runtime qualification command needs the pinned Python dependencies and fonts from the runtime image. Run it inside that image when the host does not have them. It exercises actual HTTP jobs against a local mock model broker, generates the complete file pack, and checks malformed inputs, cancellation and provider failures. The fresh D1 schema includes the estate tables. The Worker declares the SQLite Durable Objects for the `ESTATE_JOBS` and `ESTATE_CONTAINERS` bindings. The estate container uses the Office image with `OFFICE_RUNTIME_MODE=estate`.

The estate container capacity defaults to three instances and can be changed with `estateMaxInstances` in deployment settings. Enabling the plugin requires both a configured copy model and an OpenRouter key for visual analysis. The enable endpoint reports missing setup without enabling the agency.

Brand analysis, document extraction, property assistance and marketing packs share one execution slot per agency. The agency can have at most 20 of these jobs queued, retrying or running. A job waiting for its slot keeps its retry budget. Social video, CRM brochures and voice transcription have their own controls.

Individual uploads retain the Office upload limit. A single property job accepts at most 20 MiB of selected source assets and produces at most 20 MiB of outputs. For campaign generation, JPEG and PNG property photographs over 2 MiB, or a selected set over 20 MiB, are resized and recompressed through `ESTATE_IMAGES` immediately before the runtime payload is assembled. The service tries deterministic 2400 px, 1800 px and 1200 px profiles until the source payload fits. Originals remain unchanged in private R2, and no asset metadata is rewritten. Deployments that need this automatic behaviour must configure the `ESTATE_IMAGES` binding; without it, large photo selections fail with an actionable error. Inputs that cannot be resized, including individual photographs above the binding’s 20 MB source limit, must fit within the processing cap. Resize oversized photographs before uploading or leave them out of the campaign.

Property cards display a WebP thumbnail from the earliest eligible JPEG or PNG photo. The Worker checks agency access and source availability before consulting its seven-day edge cache or using the `ESTATE_IMAGES` binding to resize a photo from private R2. Browsers may also privately cache thumbnails for seven days, so a previously viewed image can remain visible locally after access changes or deletion until it expires. The binding accepts source images up to 20 MB. Cards show a placeholder when a thumbnail is unavailable, and the property record still offers the original download. Cloudflare counts distinct transformations against the account's [Images allowance](https://developers.cloudflare.com/images/pricing/).

Keep the plugin disabled for other organisations during the pilot. Test both a sale and a letting with real agency assets and inspect actual downloaded files before enabling more organisations. Disabling the plugin preserves its saved data.

Worker deployment completion does not establish that the container image rollout has finished. Confirm the estate application's target image is current and its active rollout has cleared before running production acceptance jobs. Estate-only releases can pin the existing Workspace image to avoid restarting private Office workspaces.

BER templates use the official SEAI artwork and distinguish certificates issued before 24 May 2026 from the simplified scale introduced on that date. Source: https://www.seai.ie/ber/ber-advertising . Advertising checks are a preparation aid; property facts and final outputs require human review.
