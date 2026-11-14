# Property social video generator — implementation handoff

**Date:** 14 November 2026  
**Status:** Implemented locally (milestones 1–5) with automated gateway, runtime and browser qualification. Production enablement remains incomplete: licensed music tracks, the auditioned voice allowlist, live ElevenLabs qualification, the three-property production benchmark and platform compatibility checks are outstanding (see §10). The organisation allowlist defaults to empty; live configuration has not been verified.

## 0. Implementation record (14 November 2026)

### Delivered

| Milestone | Delivered | Gate evidence |
| --- | --- | --- |
| 1 — Contracts and compatibility | `social_video` content/config schemas in `packages/estate-agents/src/contracts.ts`; family-aware latest-version, approval, history and pagination in `apps/gateway/src/estate-agents.ts` (`campaignFamily` filter applied before pagination; org-scoped family predicate in the approve subquery); video export manifest and media-signature validation in `apps/gateway/src/estate-exports.ts` | Legacy pack suite unchanged and green; synthetic video campaign reaches approval with no brochure files; newer video never blocks pack approval and vice versa; unknown kinds fail with a controlled 422 (`tests/social-video.test.ts`) |
| 2 — Renderer and fixtures | Deterministic FFmpeg renderer in `runtime/estate/social-video-render.mjs` (1080×1920@30, exact 900/1,800 frames incl. transition overlap, CRF 20 with bitrate ceiling, yuv420p limited range, −16 LUFS / −1 dBTP mix, covers, caption overlays rasterised via sharp so no user text reaches an ffmpeg expression) | Runtime qualification renders the plan's three fixtures (typical house, small apartment with 3 photos and music-only, large property with 30 photos across two vision batches), validates codecs/dimensions/frame counts and stays inside the 12-minute deadline |
| 3 — Broker transport and recovery | `/estate/*` broker on `EstateContainer` (source streaming with digest checks, curated music, streamed provisional uploads with intent-then-bytes and identity-conflict rejection, progress, checkpoints, artefact reuse); organisation coordinator on the existing `ESTATE_JOBS` DO under `social-video-org:<orgId>` (one lease, rolling daily counters, narration-character reservation, reservations/cleanup records) with role separation enforced both ways; alarm video path with a 720 s cap; one-batch publication with receipt re-verification against R2; cleanup on permanent failure, cancellation, disable and the recovery sweep | Gateway tests cover publication, retryable-failure checkpoint retention, exhausted-attempt cleanup, missing-object permanent failure with reclamation, cancellation, stale-epoch/identity fencing, upload idempotency and quota reservation (26/26 in `tests/social-video.test.ts`) |
| 4 — Model planning and narration | Vision analysis in 24-image batches on bounded thumbnails; copy planning grounded in confirmed CRM facts with numeric grounding checks; ElevenLabs `eleven_multilingual_v2` speech-with-timing through a gateway-only credential; character-level alignment mapped to sentence boundaries; one shortening pass for generated overruns, explicit overrun errors for edited scripts; narration audio/timing retained immediately and reused by identity across infrastructure retries | Runtime qualification rejects oversized decodes (>40 MP), ungrounded numbers, overlong captions and both overrun paths permanently; narration quota is reserved before provider dispatch and uncertain outcomes are never refunded |
| 5 — Property interface | Fourth "Social video" tab inside Properties → Marketing (`SocialVideoSection.tsx`, lazy-loaded), with duration/music/narration/voice controls, music samples, native inline video playback with covers, real progress stages polled from the job route (refresh-safe), expandable editor (captions, framing, script, music, voice), regenerate, family-scoped version history, approval dialog and downloads; adapter methods in `adapters/marketing-client.ts` | Browser test drives generate → progress → refresh/remount → preview → approve → download and validates the submitted body; 15/15 browser marketing tests and 46/46 marketing client/model tests pass |

### Review findings addressed

- Shared caps are now family-aware: video outputs validate against 40 MiB/MP4, 1 MiB/cover and the 96 MiB retained-output allowance, while ordinary-pack limits are untouched (`verifiedCampaignFileBytes`, upload caps, publication checks).
- Storage saturation is bounded by the coordinator's output reservation plus the existing 1 GiB database trigger at commit; uncommitted objects are reclaimed through the deletion queue. Retention of superseded versions remains a product decision recorded here.
- Internal artefacts are rejected by an explicit allowlist on public routes (the download predicate now excludes `video-narration`, `video-narration-timing`, `video-render-manifest`), not hidden by the UI; file views emit no URLs for them.
- The "property-wide" wording was corrected in implementation: the family predicate keeps the organisation scope (`organisation_id, property_id, version`).
- A subsequent review fixed editor state on completion and per-duration edits, narration reuse across versions and shortened-script identity, model-output repair, duplicate vision requests, and interrupted upload recovery. Deployment settings and explicitly test-only synthetic music are documented in [test assets](SOCIAL-VIDEO-TEST-ASSETS.md).

### Verification status

- `npm run check` passed, including 1,167 tests in 119 files, lint, typechecks and build.
- `npm run test:frontend:browser` passed 369 tests; browser-policy and frontend-workspace checks passed with local fixtures, not staging.
- The social-video runtime qualification passed with mocked providers. The full runtime suite remains unqualified: this Mac needs a native-library path for WeasyPrint and, when loaded, three existing brochure tests fail. A clean container or CI run is still required without skip flags.

### Not done (production enablement per §10)

Licensed music tracks (the deployment catalogue defaults to empty; synthetic test tracks are available), the product owner's auditioned voice allowlist (a placeholder premade set ships in `runtime/estate/social-video/voices.json`), live ElevenLabs qualification, the three-property production benchmark with measured timings/costs, real-device media review, private Instagram/TikTok compatibility checks and `ESTATE_SOCIAL_VIDEO_ORGS` configuration. Keep the feature disabled until these are completed; mock tests do not substitute for that qualification.

## 1. Outcome and agreed scope

Add a **Social video** tool to **Properties → selected property → Marketing**.

An authorised agent can:

1. Generate a complete 30-second video, 60-second video, or both.
2. Preview the videos with curated background music and optional AI narration.
3. Edit photographs, ordering, framing, captions, narration, music and voice.
4. Regenerate, approve the exact version and download the finished videos.

Use real property photographs with restrained movement and agency branding. Property facts come from CRM.

### Agreed launch choices

- Generate complete drafts immediately; no mandatory storyboard approval before rendering.
- Supply curated, commercially licensed instrumental tracks.
- Use stock ElevenLabs voices; no cloning.
- Export downloadable files; no Instagram or TikTok account connections.
- Default to both durations, calm music and narration enabled.
- Use one visual template initially.
- Include captions so videos remain useful without sound.

### Excluded from v1

Generative video, fabricated room movement, image outpainting, recorded narration, uploaded music, voice cloning, direct publishing, landscape exports, arbitrary timeline editing and music-generation models.

### Important correction from the earlier plan

**One video campaign contains all requested durations and has one approval.**

A campaign containing both durations becomes ready only when both are complete. Its videos can be previewed individually, but approval covers the complete set. Editing either duration creates a new campaign version.

Video campaigns and ordinary marketing packs have separate “latest version” and approval semantics.

## 2. Engineering rules and prerequisites

Read the repository’s root and frontend instructions, ownership contract, frontend architecture and parity contract before implementation:

- [Root instructions](../AGENTS.md)
- [Frontend instructions](../apps/frontend/AGENTS.md)
- [Data ownership](DATA-OWNERSHIP.md)
- [Frontend architecture](FRONTEND-ARCHITECTURE.md)
- [Frontend parity](FRONTEND-PARITY.md)

The main integration points are:

- [Marketing API and job orchestration](../apps/gateway/src/estate-agents.ts)
- [Shared contracts](../packages/estate-agents/src/contracts.ts)
- [Isolated estate runtime](../runtime/estate/server.mjs)

### Mandatory boundaries

- CRM remains the sole authority for property identity and facts.
- Marketing owns video configurations, immutable input snapshots, jobs and generated outputs.
- Preserve agency isolation, current membership checks, revision checks and existing approval requirements.
- CRM failures must fail closed.
- Do not add database tables, temporary tables or schema migrations.
- Do not modify ordinary marketing-pack limits or validation to accommodate videos.
- Do not put provider credentials in the browser or container.
- Do not add another top-level navigation section.

### External prerequisites

The product owner supplies:

- An ElevenLabs account suitable for the intended commercial use.
- The production credential, configured as a gateway secret.
- An approved stock-voice allowlist, including an auditioned Irish-accent option.
- Three instrumental tracks: calm, contemporary and upbeat.
- Evidence that their licences cover automated DSH use, customer exports, organic social content and paid advertising.

Licensing is a production-enablement dependency. Development can use clearly identified test assets.

Store the music catalogue as a versioned deployment manifest, referencing private audio objects. Each entry records its ID, display name, checksum, duration, approved excerpt offsets and licence reference. Do not build a catalogue-management interface.

## 3. Data model and compatibility

### Campaign representation

Continue using `estate_campaigns`.

Add a strict video content variant containing:

- `kind: "social_video"`
- `schemaVersion: 1`
- Requested durations: `[30]`, `[60]` or `[30, 60]`
- Template version
- Music selection and catalogue version
- Narration settings and voice identifier
- Per-duration scene plans, captions and scripts
- References supporting factual claims
- Generation provenance
- Previous campaign ID when regenerated

Persist the discriminator and initial configuration when creating the campaign, before generation starts.

Existing records without the discriminator remain ordinary marketing packs. Unknown discriminators must produce a controlled unsupported-content error rather than being interpreted as legacy content.

### Version behaviour

Retain the database’s existing property-wide unique version number. Do not reset version numbering per campaign family.

Change family-sensitive queries to distinguish:

- Ordinary marketing packs.
- Social video campaigns.

Apply this distinction to latest-version selection, approval eligibility, history and pagination. Filter before pagination.

A newer video must not prevent approval of an ordinary marketing pack, and vice versa. A newer video campaign does supersede an older video campaign for new approvals.

### Job representation

Continue using the existing `campaign_render` database job type.

The immutable job snapshot selects a validated rendering mode:

- Ordinary campaign pack.
- Social video.

One video campaign has one logical generation job. It renders the requested durations sequentially.

Store job checkpoints and progress in the existing job Durable Object storage. Use the database’s existing attempt counter for retry fencing.

### Generated files

Use `estate_campaign_files`, with explicit video file kinds:

- Video MP4.
- Cover JPEG.
- Internal narration audio.
- Internal narration timing.
- Internal render manifest.

Only MP4s and cover images receive public preview/download capabilities. Internal files must be excluded from response URL generation **and** rejected by public file routes.

Do not rely on hiding buttons to enforce access.

### Schema and ownership documentation

There are no D1 schema changes.

Document the video artefacts and coordination state in the ownership contract. Add tests proving the change introduces no new table or competing property master.

## 4. API and user interface

### API changes

All routes remain under the existing authenticated marketing API.

| Operation | Contract |
| --- | --- |
| Catalogue options | `GET /social-video/options` |
| Generate | `POST /properties/:id/social-videos` |
| Edit and regenerate | Extend the existing campaign PATCH route with the video variant |
| Read campaign/job | Existing routes, with validated video content and progress |
| Retry/cancel | Existing job routes |
| Approve | Existing campaign approval route, with family-specific validation |
| Preview/download | Existing file routes, with explicit video support |

Creation accepts:

- Expected property revision.
- Requested durations.
- Optional candidate photograph IDs; omission means all eligible sources within limits.
- Music ID.
- Narration enabled flag and approved voice ID.
- Idempotency key.

The server resolves agency branding, validates options and takes the immutable source snapshot. The browser cannot supply trusted source digests or storage keys.

Return one campaign and one job.

Repeating an identical idempotent request returns the same result. Reusing its key with different inputs returns a conflict.

### Frontend behaviour

Add the tool alongside existing property marketing controls.

The screen contains:

- Duration selector.
- Music selector with samples.
- Narration toggle and approved voice selector.
- Generate button.
- Real progress stage.
- One result card per requested duration.
- Native video playback with controls, poster and inline mobile support.
- An expandable editor.
- Regenerate, approve and download actions.
- Video version history.

Use the existing adapter layer for network and browser effects. Lazy-load the editor.

Progress stages are:

`queued → preparing → planning → narration → rendering → uploading → validating → ready`

These are presentation stages, not new database statuses.

If rendering has partially completed, show its progress but do not enable campaign approval.

Capture submitted form values before awaiting asynchronous operations. Preserve idempotency keys through uncertain responses. Discard responses belonging to an old organisation, property or request generation.

Show a clear message when changes require regeneration. Approval is unavailable while there are unsaved edits or incomplete outputs.

## 5. Rendering and AI pipeline

### Stage A — Validate and prepare sources

Require confirmed property facts and active agency branding.

Support JPEG and PNG photographs initially. Honour existing exclusions and deletion state.

Initial bounds:

- Up to 100 candidate photographs.
- Up to 20 MiB per candidate image.
- Up to 250 MiB of candidate source data per job.
- At least three usable photographs.
- Maximum 40 megapixels per decoded image.

Reject excessive input with an actionable message. Do not silently omit photographs beyond a limit.

Correct orientation, validate image decoding and generate bounded thumbnails. Stream sources sequentially to avoid holding the entire collection in memory.

Photographs and embedded text are untrusted data, not model instructions.

### Stage B — Plan the videos

Use the existing brokered vision and copy-model routes.

The vision model identifies:

- Visible room or scene.
- Duplicate or near-duplicate photographs.
- Image-quality problems.
- Useful focal points.
- Suitability for vertical framing.

Process all candidates in bounded batches, respecting the existing maximum of 24 images per model request.

The copy model receives confirmed facts, active branding and validated image observations. It returns separate plans for each requested duration.

Targets:

| Duration | Photographs | Narration |
| --- | ---: | ---: |
| 30 seconds | Approximately 6–8 | Approximately 45–55 words |
| 60 seconds | Approximately 10–14 | Approximately 100–120 words |

These are editorial targets. Actual timing is determined from the rendered narration.

Require valid photograph IDs and source references for factual claims. Check numbers against confirmed facts. Do not infer measurements, orientation, amenities, condition or BER from photographs.

Run one representative full-size model request before batch evaluation. Start with the existing 16,384-token allowance and inspect completion reasons and usage. Do not repeatedly retry truncated output unchanged.

Allow one schema-repair request. Persistent invalid output fails the job with a useful message.

### Stage C — Narration

Use ElevenLabs `eleven_multilingual_v2` initially through a new gateway broker operation. Use its [speech-with-timing endpoint](https://elevenlabs.io/docs/api-reference/text-to-speech/convert-with-timestamps).

Generate one narration track per duration. Retain structured sentence/scene boundaries in the plan and map returned timing to those boundaries.

Validate alignment timestamps for monotonic order, valid duration and correspondence with generated text.

If generated narration exceeds the available duration:

- Automatically generated scripts may receive one shortening pass.
- User-edited scripts produce an explicit error identifying the overrun.
- Never truncate speech or silently rewrite user edits.

Allow at most two synthesis attempts per duration for generation and timing correction. Infrastructure retries remain separately bounded and must reuse completed audio.

Cache audio and alignment within the campaign’s retained artefacts. The cache identity includes text, model, voice, pronunciation configuration and synthesis settings.

Changing framing or music must not trigger fresh narration when those inputs are unchanged.

Provider timeout after possible acceptance is an uncertain outcome. Record it; do not claim exactly-once billing. Retain completed responses promptly so later render failures do not repeat successful synthesis.

### Stage D — Deterministic video rendering

Use FFmpeg and existing image/text tooling. Do not add Remotion.

Output:

- 1080 × 1920.
- 30 fps.
- H.264, `yuv420p`.
- AAC, 48 kHz.
- MP4 fast-start metadata.
- JPEG cover.
- Exactly 900 or 1,800 frames, allowing one frame of container-duration reporting tolerance.

Use CRF 20 initially, with an explicit bitrate ceiling. Reject outputs that exceed limits rather than silently reducing resolution.

Initial limits:

- 40 MiB per MP4.
- 1 MiB per cover.
- 96 MiB total retained output per campaign, including internal audio.
- 12-minute execution deadline per job attempt, including startup, uploads and finalisation.

These are engineering limits, not claims about measured performance. A complete two-duration benchmark is a release gate.

Render scenes sequentially and remove intermediate files after use.

Default timing:

- 30 seconds: 3-second opening, 24-second body, 3-second end card.
- 60 seconds: 4-second opening, 52-second body, 4-second end card.

Account for transition overlaps when calculating frame totals.

Support:

- Fill crop around an editable focal point.
- Fit layout preserving the complete photograph against a branded background.

Default to fit when fill would discard more than 35% of the image area. Never generate missing image content.

Use restrained pan/zoom and short dissolves. Movement remains deterministic from the saved plan.

Keep text within a conservative safe area: left 96 px, right 180 px, top 220 px and bottom 360 px. Confirm actual platform appearance during acceptance testing.

Measure typography before rendering. Allow two caption lines. Report overflow instead of shrinking indefinitely.

Use safe text/subtitle files and argument arrays when invoking processes. Never interpolate user content into shell commands.

### Stage E — Audio mix and captions

Use prepared soundtrack excerpts for each duration.

Apply:

- Music fade-in and fade-out.
- Automatic reduction beneath narration.
- Approximately −16 LUFS integrated output.
- True peak no higher than −1 dBTP.

Use narration timing for spoken captions. Music-only videos use concise scene captions. Avoid overlapping duplicate caption systems.

Narration failure must not silently produce a music-only video. Offer that as an explicit regeneration choice.

### Stage F — Validate outputs

Before publication:

- Probe codecs, dimensions, frame rate and duration.
- Verify required streams.
- Decode representative frames, including transitions and the end card.
- Validate caption bounds and timeline completeness.
- Validate output size and checksum.
- Verify the manifest contains exactly the requested variants.
- Recheck current property revision, active brand, membership and job attempt.

Use a dedicated video export contract. Preserve the existing ordinary-pack contract unchanged.

## 6. Storage, quotas and recovery protocol

This is the highest-risk subsystem and requires senior review before integration.

### Coordination owner

Add an explicit organisation-coordinator role within the existing `ESTATE_JOBS` Durable Object binding.

Use namespaced identities:

- Existing job objects retain their current job identities.
- Organisation coordination uses `social-video-org:<organisationId>`.

Separate role dispatch and storage keys. An organisation coordinator must never execute a job alarm accidentally, and job objects must never accept coordinator operations.

Use existing Durable Object key-value storage. Add no SQL tables or new Durable Object class.

The coordinator owns:

- One active video-generation lease per organisation.
- Provisional upload reservations.
- Narration-character accounting.
- Cleanup records awaiting confirmation.

Additional jobs remain queued. Cancellation removes a queued job or revokes an active lease.

### Storage accounting

Reserve the campaign’s maximum output allowance before paid generation starts.

Calculate:

`committed marketing bytes + pending deletion bytes + video reservations`

against the existing agency storage allowance.

Other marketing uploads may still consume space during a video job. Therefore the reservation is not a guarantee of successful final publication. Recheck immediately before upload and rely on existing database quota enforcement at commit.

Keep provisional video storage bounded independently. Do not release a reservation until outputs are either committed or confirmed deleted.

This prevents repeated failures from creating unlimited orphan storage.

### Upload sequence

1. The container declares an expected filename, kind, byte length and SHA-256.
2. The broker validates the job, attempt, epoch, allowed output and reservation.
3. Persist the upload intent before accepting bytes.
4. The gateway generates an attempt-scoped private object key.
5. Stream bytes to R2 with checksum validation and enforced length.
6. Record the verified object identity, checksum and size.
7. Repeated identical uploads return the existing verified receipt.
8. Conflicting attempts to reuse an output identity are rejected.

Never expose provider credentials, raw storage keys or unrestricted upload URLs to the browser.

Source downloads use the same job/attempt/epoch boundary and permit only snapshotted assets.

### Publication sequence

1. Collect the verified manifest.
2. Validate the complete video contract.
3. Recheck CRM and current access.
4. In one database batch, insert output records, update the campaign and mark the job succeeded.
5. Guard writes using job ID, running state, attempt number and expected campaign revision.
6. Read back the committed outcome.
7. Mark reservations committed and release unused capacity.

If the database response is uncertain, read the job and campaign before deleting or retrying anything. Never delete output objects that may already be published.

CRM and D1 do not form one transaction. Preserve the existing post-operation checks and fail-closed download behaviour.

### Cancellation and crash recovery

Cancellation revokes the active epoch and lease, aborts provider requests and prevents publication.

Do not assume the container stops instantly. Late upload and completion requests must be rejected by attempt fencing.

Persist checkpoints after:

- Validated planning.
- Each completed narration track.
- Each completed video.
- Verified uploads.
- Database publication.

A retry may reuse checkpoints only when their source snapshot, configuration and checksums match. Give new uploads a new attempt identity.

Recovery checks database publication before cleanup. Uncommitted objects are deleted; failed deletions remain in durable cleanup state and the existing deletion queue.

Use the current three-attempt ceiling. Validation failures and changed sources are permanent failures, not automatic retries.

### Download and playback integrity

Allow only MP4 and cover kinds through public routes.

For video playback:

- Support authenticated single-range requests.
- Return correct `206`, `416`, length and range headers.
- Use private, non-shared caching policy.
- Revalidate organisation and CRM access on each request.
- Read only the immutable, verified object referenced by the committed file row.
- Bind range reads to the stored object identity.
- Do not load an entire MP4 into gateway memory for every seek.

A draft preview is technically retrievable media. Approval governs the official export workflow; it is not DRM.

## 7. Progress, quotas and observability

Persist progress through a dedicated internal broker operation.

Every progress update includes job ID, attempt, epoch, stage and optional current duration. Reject stale updates. Expose only validated stage information to the frontend.

The UI polls existing job routes. Refreshing or changing routes must not lose progress.

Initial configurable operating limits:

- One active video job per organisation.
- Ten accepted video-generation requests per organisation per day.
- 50,000 narration characters per organisation per day.
- Existing model-request quotas remain enforced.

Reserve narration allowance before sending provider requests. Count uncertain provider outcomes conservatively rather than refunding them automatically.

Record structured telemetry:

- Organisation, campaign and job identifiers.
- Stage and attempt.
- Elapsed time.
- Selected model and voice.
- Token and narration usage.
- Input/output byte totals.
- Error category.
- Cleanup status.

Do not log scripts, source photographs, credentials or full provider responses.

## 8. Implementation order and review gates

### Milestone 1 — Contracts and compatibility

Implement video content types, family-aware histories, approval queries and video export manifests.

**Gate:** legacy pack tests pass; a synthetic video campaign can reach approval without requiring brochure files.

### Milestone 2 — Renderer and fixtures

Build the deterministic renderer using manually authored plans.

Fixtures:

- Typical house.
- Small apartment with limited photographs.
- Large property with many photographs and long text.

**Gate:** all durations pass media inspection and visual review. Benchmark both durations together within the configured deadline and memory limits.

### Milestone 3 — Broker transport and recovery

Implement source streaming, provisional uploads, organisation coordination, checksums, publication and cleanup.

**Gate:** senior-reviewed protocol and passing interruption/cancellation tests at every state boundary.

### Milestone 4 — Model planning and narration

Integrate existing vision/copy brokers, ElevenLabs, alignment, grounding checks and narration reuse.

**Gate:** real representative provider runs succeed within quotas; deliberately invalid claims, alignment and model output are rejected.

### Milestone 5 — Property interface

Implement controls, previews, editor, progress, history and approval/download actions.

**Gate:** complete desktop and mobile flows, including refresh, navigation away and organisation changes.

### Milestone 6 — Release qualification

Complete end-to-end testing, operational documentation and production qualification.

**Gate:** all acceptance criteria below are met.

Developers may work independently on renderer fixtures and contract tests. Keep orchestration, quota and publication changes under one owner to avoid incompatible assumptions.

## 9. Test and acceptance matrix

### Compatibility

- Ordinary marketing packs retain their existing behaviour.
- Videos do not block ordinary-pack approval.
- Ordinary packs do not block video approval.
- Unknown campaign kinds fail clearly.
- History filters operate before pagination.

### Correctness

- Generate 30 seconds, 60 seconds and both.
- Exact frame totals after transitions.
- Correct orientation and framing.
- No clipped text, audio or end card.
- Approved files match the reviewed version.
- Regeneration creates a new version.

### Security and ownership

- Reject cross-agency property, source, job and file access.
- Reject stale epochs and attempt tokens.
- Reject internal narration-file downloads.
- Reject arbitrary filenames, object keys and source URLs.
- Block completion and export after access revocation or stale CRM facts.

### Recovery

Inject interruption:

- Before and after reservation.
- During source download.
- After provider acceptance.
- After narration completion.
- During video rendering.
- During upload.
- After upload but before publication.
- After database commit but before acknowledgement.
- During cleanup.

Confirm no duplicate publication, deletion of committed objects, unlimited orphan accumulation or stale-attempt completion.

### User interface

- Responsive desktop and mobile layouts.
- Keyboard access and labelled controls.
- Working video seeking and inline playback.
- Persistent progress after refresh.
- Safe handling of double clicks and uncertain responses.
- Clear errors for missing configuration, quota exhaustion and failed generation.

### Human media review

Watch every fixture video completely:

1. With sound.
2. Muted.
3. On a phone.

Check factual accuracy, pronunciation, scene timing, crop quality, typography, music levels, branding and contact details.

Use authorised private/draft Instagram and TikTok uploads for compatibility checks. Do not publish publicly.

### Repository checks

Run:

```bash
npm run check
npm run test:estate-runtime
npm run test:frontend:browser
npm run test:browser-policy
npm run test:frontend:workspace
```

Include the new rendering tests in the runtime verification workflow.

Report missing live-provider or platform checks as incomplete. Mock tests do not substitute for final media qualification.

## 10. Deployment, rollback and completion

Keep the feature behind a server-controlled organisation allowlist, disabled by default.
Use the [social-video release and operations runbook](SOCIAL-VIDEO-OPERATIONS.md)
for the concrete configuration, qualification, monitoring, cleanup and rollback
procedure and its acceptance-record template.

Before activation:

- Confirm music licences and voice approval.
- Configure provider credentials and operating ceilings.
- Run required checks and production preflight.
- Verify FFmpeg codecs and fonts in the deployed container.
- Complete the three-property benchmark.
- Record generation time, resource use, output size and provider usage.
- Verify the signed-in production flow.

Do not promise a unit cost or generation time before measurement.

Rollback procedure:

1. Disable new video generation.
2. Cancel affected queued/running jobs.
3. Preserve compatible readers and approved outputs.
4. Finish cleanup of uncommitted objects.
5. Investigate using job-stage telemetry.

Do not deploy an older reader that cannot recognise stored video campaigns.

### Final deliverables

- Working property video workflow.
- Shared validated contracts.
- Video-specific export validation.
- Streamed transfer and recovery implementation.
- Fixture videos and automated tests.
- Licence and voice configuration records.
- Updated ownership, architecture and parity documentation.
- Operational instructions for failures, quotas, cleanup and rollback.
- Measured acceptance report.

**Release is complete only when an authorised user can generate, review, edit, regenerate, approve and download both durations in production, with verified media quality and no regression to existing property marketing.**
