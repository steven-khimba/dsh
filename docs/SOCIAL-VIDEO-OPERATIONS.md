# Social video release and operations

The social-video workflow is disabled unless an organisation is explicitly
listed in `ESTATE_SOCIAL_VIDEO_ORGS`. Keep that list empty until every release
gate in this document is complete. Deploy the compatible reader before enabling
generation; once a social-video campaign exists, do not roll back to a Worker or
container that cannot recognise `content_json.kind = "social_video"`.

This runbook supplements [the main operations guide](OPERATIONS.md) and the
[implementation plan](SOCIAL-VIDEO-IMPLEMENTATION-PLAN.md). It does not replace
the normal schema, ownership, build, deployment or signed-in acceptance checks.

## Production inputs

Record the following outside the repository's tracked files before activation:

- the exact organisation ID approved for the pilot;
- an ElevenLabs production credential and confirmation that its intended use is
  permitted by the account's commercial terms;
- the approved stock-voice IDs, including the auditioned Irish-accent option,
  with reviewer and review date;
- three instrumental tracks (calm, contemporary and upbeat), their licence
  references, permitted uses and expiry or renewal terms;
- the initial daily generation and narration-character ceilings; and
- the release commit, Worker version and estate-container image digest.

Upload each music object to the private `FILES` R2 bucket. The catalogue entry
must contain the object key, exact byte length, SHA-256 digest, duration, valid
30- and 60-second excerpt offsets and licence reference. Do not enable public R2
access. Validate that each excerpt ends within the licensed track and that the
object bytes match the catalogue before adding an organisation to the allowlist.

The deployment must provide these Worker bindings:

| Binding | Required value |
| --- | --- |
| `ELEVENLABS_API_KEY` | Worker secret; required only for narrated generation |
| `ESTATE_SOCIAL_VIDEO_MUSIC` | Version 1 catalogue JSON; may be a normal Worker variable because it contains metadata and private object keys, not audio or credentials |
| `ESTATE_SOCIAL_VIDEO_DAILY_GENERATIONS` | Integer from 1 to 1,000; defaults to 10 |
| `ESTATE_SOCIAL_VIDEO_DAILY_NARRATION_CHARACTERS` | Integer from 1,000 to 1,000,000; defaults to 50,000 |
| `ESTATE_SOCIAL_VIDEO_ORGS` | Comma-separated exact organisation IDs; an empty or missing value disables generation everywhere |

Treat private object keys as operational metadata: do not place them in browser
responses, screenshots or public release evidence. Keep the ElevenLabs value in
the ignored deployment secrets file or the target secret store and never print
it while checking configuration.

## Qualification sequence

1. Deploy the compatible Worker and estate container with
   `ESTATE_SOCIAL_VIDEO_ORGS` empty. Confirm ordinary marketing campaigns still
   generate, approve and download.
2. Run the repository gates from a clean checkout with normal CI settings:

   ```sh
   npm run check
   npm run test:estate-runtime
   npm run test:frontend:browser
   npm run test:browser-policy
   npm run test:frontend:workspace
   npm run preflight -- staging
   ```

   Do not use `ESTATE_SOCIAL_VIDEO_ONLY` or `ESTATE_SKIP_PYTHON` as release
   evidence. Those switches are local diagnostics, not the full qualification.
3. Verify the deployed estate image contains FFmpeg with H.264, AAC and MP3
   support and the fonts used by the renderer. Record the image digest and the
   command output without credentials or customer content.
4. Add only the staging pilot organisation to the allowlist. Verify that a
   non-allowlisted organisation receives no enabled social-video catalogue and
   cannot create a video through the API.
5. Run one live narrated 30-second generation first. Confirm that provider
   timing is monotonic, the spoken text matches the script, the narration is
   reused after a deliberate render retry, and usage remains within the
   reserved character allowance.
6. Run the three-property benchmark: a typical house, a small apartment using
   three photographs and music only, and a large property using 30 photographs
   across multiple vision batches. Generate both durations together for the
   narrated cases. Record wall time, attempt count, input bytes, peak resource
   observations, narration characters, model usage, output bytes and any
   provider charge available from the provider receipt.
7. Watch every output completely with sound, muted and on a representative
   phone. Check property facts, pronunciation, scene timing, framing, text safe
   areas, end cards, branding, contact details, music balance and captions.
8. Upload the outputs privately or as drafts to the supported Instagram and
   TikTok applications. Confirm that each platform accepts, decodes, seeks and
   plays the file correctly. Do not publish a qualification property publicly.
9. In a signed-in staging session, complete generate, refresh during progress,
   navigate away and back, preview, edit, regenerate, approve and download for
   both durations. Repeat the access checks after switching organisation and
   after revoking the generating user's membership.
10. Run the same preflight against production and deploy with the production
    allowlist still empty. Complete the ordinary signed-in smoke test, then add
    only the approved production pilot ID and repeat the complete social-video
    flow before admitting another organisation.

## Acceptance record

Store a dated acceptance report with the private release evidence. Use one row
per generated campaign and leave an item explicitly incomplete rather than
substituting a mock result.

| Field | Record |
| --- | --- |
| Environment, release commit, Worker version, image digest | |
| Organisation and property reference | Use internal IDs; exclude address and personal data from general logs |
| Requested durations and narration/voice/music IDs | |
| Start, ready and approval times | UTC |
| Attempts and terminal status | |
| Candidate count and input bytes | |
| Model/token and narration-character usage | |
| MP4, cover and retained-output byte totals | |
| Media review: sound, muted, phone | Reviewer and result |
| Instagram/TikTok private compatibility | Application/version, reviewer and result |
| Provider usage or charge | Source receipt; do not estimate missing values |
| Issues, cleanup outcome and release decision | |

Do not state a generation-time or unit-cost commitment until the production
benchmark establishes it. Approval is complete only when both requested
durations belong to the reviewed campaign revision and the downloaded files
match that approved revision.

## Monitoring and failure handling

Use the campaign and job IDs shown by the authenticated application when
investigating. Logs may contain identifiers, stage, attempt, elapsed time,
selected voice/model, byte counts, usage totals, error category and cleanup
status. They must not contain scripts, photographs, credentials, full provider
responses or raw storage keys.

For a stuck or failed campaign, establish these facts before retrying:

1. The job is still owned by the expected organisation and its campaign has
   `kind = "social_video"`.
2. The current job status, attempt number and last validated progress stage are
   consistent. A progress update from an older attempt is stale evidence.
3. The user's membership, Estate Agents setting, CRM property revision and
   active brand revision still match the immutable snapshot.
4. The music object, provider configuration and generation/narration ceilings
   are available without changing the snapshot.
5. Any published file rows point to immutable objects whose byte lengths and
   digests match. Internal narration and render-manifest artefacts remain
   unavailable through public file routes.

Use the authenticated cancel action for a queued, retrying or running job before
making an incompatible configuration change. Retry only the failures classified
as retryable by the service. Source changes, access revocation, invalid model
output, grounding failure, narration overrun for an edited script and failed
media validation require a corrected new campaign version rather than repeated
automatic attempts. An uncertain provider outcome consumes its reserved
narration allowance; do not manually refund it without evidence that no request
was accepted.

Failed deletion attempts are retained in `estate_storage_deletions` and retried
by scheduled reconciliation. During incident review, record the queue count and
oldest age for the affected organisation. Never delete an object solely because
it appears in a provisional-upload log: first prove that no succeeded job or
committed `estate_campaign_files` row references it. Escalate a growing or aged
queue before enabling further organisations.

Quota exhaustion is a normal refusal, not a reason to edit Durable Object state.
Increase a ceiling only through reviewed deployment configuration. Daily
generation and narration usage use rolling 24-hour records and are scoped to the
organisation; one active video job per organisation remains the concurrency
limit.

## Rollback

1. Remove the affected organisation IDs from `ESTATE_SOCIAL_VIDEO_ORGS` and
   deploy that configuration. Confirm the options endpoint reports the feature
   disabled and a new creation request is rejected.
2. Cancel every queued, retrying or running social-video job for those
   organisations through the authenticated application. Record the job IDs and
   final states.
3. Leave the compatible Worker, estate container, campaign/file readers and
   database schema deployed. Existing drafts, approved outputs and downloads
   must remain readable; do not deploy an older reader.
4. Confirm active leases are released, uncommitted reservations are reclaimed,
   and failed R2 deletions appear in `estate_storage_deletions`. Allow scheduled
   reconciliation to drain the queue and retain the before/after counts.
5. Check succeeded jobs and committed file rows before removing any provisional
   objects. Preserve all approved campaign objects and evidence.
6. Record the incident stage, attempts, provider usage, affected releases and
   cleanup result. Re-enable one staging organisation only after the root cause
   is fixed and the relevant qualification steps pass again.

Disabling all Estate Agents activity is a broader emergency measure. Use the
existing owner/admin disable action only when the incident is not confined to
social-video generation; it cancels other active Estate jobs as well.
