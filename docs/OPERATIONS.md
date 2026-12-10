# Deployment and operation

## Workspace startup

The gateway serves the built native Harness interface after workspace-session
authorisation, while the existing Workspace Durable Object starts its runtime
in the background. The single native shell shows connection progress; account
screens do not wait for chat/session hydration. Native APIs and conversations
retain their readiness and authorisation barriers. A workspace stays warm for
30 minutes after its last container activity.

The package build exports the pinned hosted-profile client graph and versioned
static assets together with the account frontend. Do not deploy a hand-copied
native shell or mix assets from another runtime/profile build. The build audit
checks the export; its metadata stays in `dist/frontend-build`. A missing shell
returns a 503 instead of silently reverting to the slow document path.

Each shared native startup attempt logs one metadata-only
`workspace_start_terminal` event, including `outcome`, cold/warm `mode`,
`totalMs`, `preparationMs`, `containerMs` and `nativeReadyMs`. Concurrent callers
share that attempt and diagnostic. Failure records add the error category only;
they exclude credentials, identities, content and raw error messages.

## Required configuration

Use a separate staging environment before enabling a customer beta. Copy `deployment.example.json` to `deployment.staging.json` and supply the Cloudflare account ID, zone, account origin, workspace domain, D1 database ID, Google login client ID and selected model provider. Office connector client IDs are optional and separate from Google sign-in. The account host and wildcard workspace host must be different in the default `subdomain` routing mode. Set `workspaceRouting: "shared"` to serve private workspaces at the account origin, with account controls at `/account`. New shared-mode installations attach only the account custom domain and select the workspace from the authenticated user and organisation. When migrating an existing subdomain installation, keep `workspaceRoutingEnabled: true` so recognised old workspace UI bookmarks remain attached and enter through the account origin. Unrelated legacy API and asset paths are rejected, as are mutations sent to an old host. The settings files are ignored by Git.

To publish the account page before provider setup, set `setupOnly: true` in the deployment settings. By default this deploys the actual Worker and container with only the account custom-domain route. The gateway blocks every authentication, connection, workspace and private-data route, including requests carrying an existing session. `/health` reports `setupRequired: true`. Only a valid encryption key is required in this mode; blank provider secrets are omitted from the upload. This is a closed setup deployment, not a usable customer beta.

To qualify workspace DNS and HTTPS before activation, keep `setupOnly: true` and set `workspaceRoutingEnabled: true`. This attaches the workspace base hostname as a Worker Custom Domain and adds the wildcard Worker route while the same gateway setup gate remains active. A matching workspace hostname must return the setup-in-progress `503` response and cannot open a private workspace. The base workspace hostname deliberately has no application route and returns `404`. The default remains `false`. Subdomain mode always attaches both routes after activation; shared mode attaches them only when this setting is true for legacy redirects.

Before activation, configure the production Google login client and one model provider, provision wildcard workspace DNS/TLS, then set `setupOnly: false` and redeploy. Full mode requires the encryption key, Google login secret and the selected model-provider secret. Google Workspace and Microsoft 365 connectors can be configured independently with their own client IDs and secrets.

Example layout: `office.example.com` for accounts and `w-<workspace-id>.workspaces.example.com` for each private workspace. The Worker has no `workers.dev` route. Provision a proxied wildcard DNS record for the workspace domain. A proxied `A` record whose content is the documentation-only address `192.0.2.1` can act as the DNS placeholder because the matching Worker route handles requests before an origin is used; do not expose it as DNS-only. Cloudflare provisions a managed certificate for the workspace base Custom Domain without requiring the paid Advanced Certificate Manager add-on, but do not infer wildcard coverage from successful base-host HTTPS. Inspect the issued certificate and verify that its SANs explicitly cover `*.workspaces.example.com`, then verify the setup-only `503` response on an actual `w-...` hostname before release.

For the Reagent installation, set `appOrigin` to `https://reagent.khimba.ai` and `workspaceRouting` to `shared`. Keep `workspaceRoutingEnabled: true` while old `dsh-workspaces.khimba.ai` links must redirect to Reagent. Existing Google subjects remain valid; new users require invitations. After deployment, stop and reopen running workspaces so their container receives the shared public and account URLs.

Do not configure R2 public access, a public bucket domain or a blanket container egress rule. The Worker supplies file downloads after checking membership; only the named `office.internal` outbound handler is permitted from the Container. No API keys, OAuth secrets or refresh tokens are passed to the runtime.

## D1 and R2

Using the intended Cloudflare account, create a dedicated D1 database and private R2 bucket:

```sh
node scripts/run.mjs wrangler d1 create dsh-office-staging
node scripts/run.mjs wrangler r2 bucket create dsh-office-staging
```

Copy the returned database ID into the settings file. Choose the required storage location/jurisdiction when provisioning; this repository does not promise EU-only processing. D1/R2 location, Containers placement, identity services and the model provider must be evaluated together if residency is a requirement.

If the R2 bucket was created with `--jurisdiction eu`, set `bucketJurisdiction: "eu"` so the Worker binds to that jurisdiction. Use `default` for an unscoped bucket.

Initialise the empty D1 database with [the current schema](../db/schema.sql) before the first deployment:

```sh
npm run db:init -- staging
```

Use `production` for a fresh production database. The command targets the database ID in the selected deployment settings and performs a read-only metadata preflight first. It refuses to apply `db/schema.sql` when any non-system database object already exists, then verifies the imported schema before reporting success. Run it once per newly created database. The former `db:remote` command was removed because its name did not distinguish destructive initialisation from read-only verification.

The emptiness preflight and import are separate D1 operations: the check is not atomic. Do not run another schema writer against the database while `db:init` is in progress. Post-import verification detects an incompatible raced DSH object, but cannot prove that no compatible or separately owned object was created concurrently. If post-import verification fails, inspect the target and the reported error; do not rerun `db:init` blindly because the import may already have completed.

Verify an existing target without changing it:

```sh
npm run db:verify -- staging
```

Use `production` to verify the production target. This read-only command checks DSH-owned tables and their attached objects against `db/schema.sql`; it permits CRM-owned objects in the shared database under the rules described below.

`scripts/deploy.mjs` generates the selected environment's Wrangler configuration and checks DSH-owned D1 tables and their attached objects against `db/schema.sql` before uploading the Worker and Linux/amd64 images. The schema check reads metadata only. CRM's separately migrated directory/coordination objects share this database and remain under their own schema owner; see [Data ownership](DATA-OWNERSHIP.md). An unexpected column, index or trigger on a DSH-owned table still blocks deployment, as does the retired property master. The image build context is the repository root. `.dockerignore` excludes secrets, local data, tests and deployment settings.

### Workspace ticket/session merge migration

Databases created before 2026-12-09 carry separate `workspace_tickets` and
`workspace_sessions` tables. Apply
`db/operations/merge-workspace-tickets-into-sessions.sql` once per existing
database as one D1 batch **before** deploying code that reads the merged `kind`-discriminated
`workspace_sessions` shape (the deploy schema check will otherwise report the
missing `kind` column and the retired `workspace_tickets` table). Outstanding
60-second tickets survive the copy as `kind='ticket'` rows and remain
usable once. Schedule a maintenance window for the migration and deploy the
updated Worker immediately afterwards. Workspace launch and ticket exchange
fail on the previous Worker once the migration has dropped the old table.

### Eircode lookup

The gateway Worker queries `opendata.cro.ie` on a Property Price Register miss
when it has no usable local address and the lookup allows outbound access.
The request includes the Eircode in its spaced, compact and case variants.
The gateway uses a shared eight-second deadline across pages, with up to 100
records per page and 1,600 records per lookup. A failed or incomplete CRO
check is reported separately from a confirmed miss.

Confirmed CRO misses expire after 24 hours. The hourly gateway maintenance
removes expired miss objects under the CRO prefix in the existing private R2
bucket. Register misses expire with their snapshots. Positive CRO matches use
the existing D1 address cache and stay eligible for local lookup for 24 hours.

### Website page site-scope schema upgrade

Older databases enforce both `UNIQUE (organisation_id, slug)` and
`UNIQUE (site_id, slug)` on website pages. The organisation constraint prevents
an agency from using the same ordinary slug on two separate CRM sites. The
deployment setting `websiteEditorPaused: true` (`WEBSITE_EDITOR_PAUSED=true` in
the Worker) pauses the public-site editor, but it
does not cover every legacy signed-in website write route. For a site with
the public-site editor enabled, set that Worker gate and allow active draft
and publication requests to drain. Before rebuilding the database, execute
`db/operations/pause-estate-website-page-writes.sql` as one remote D1 batch. Its
six exact `BEFORE INSERT`, `UPDATE` and `DELETE` triggers block writes to both
website page tables, including requests already past the Worker check.

With the database pause active, inspect the target without rebuilding it with
`node scripts/upgrade-estate-website-page-site-scope.mjs production`. A current
database is verified and left unchanged. A legacy database is reported ready
only when all six exact guards are present; partial or altered guards fail the
preflight.

Apply only as part of the coordinated website release with
`node scripts/upgrade-estate-website-page-site-scope.mjs production --apply
--maintenance-gate-confirmed`. Pause website editorial writes, allow active draft
and publication requests to drain, and keep that gate closed through migration,
deployment and signed-in acceptance. The explicit flag records that operator
confirmation; the pre-upgrade counts and post-upgrade checks are separate D1
reads and require the write pause to remain meaningful.
The command records a D1 Time Travel bookmark and row counts, then submits
`db/operations/upgrade-estate-website-page-site-scope.sql` as one atomic D1
batch. That batch stages parent and child rows in the single explicitly approved
helper, rejects unexpected inbound foreign keys or attached schema objects in the
shared database, drops the child before its parent, rebuilds both canonical
tables, restores raw version content and publication pointers, verifies complete
row equivalence, restores the indexes and guards, recreates all six write-pause
triggers in the same transaction, and removes the helper. The
preflight also requires the exact expected legacy schema. Post-checks require unchanged
counts, the exact site-scoped constraint, clean foreign keys, `PRAGMA quick_check`
and the normal canonical schema, including the exact database pause. Retain the
bookmark and count receipt with the release evidence. Keep both gates closed
through deployment and signed-in acceptance. Only after acceptance, execute
`db/operations/resume-estate-website-page-writes.sql` as one D1 batch and restore
the Worker setting. If the operation or verification fails, leave both gates
closed and review the atomic rollback state and bookmark before retrying or
deploying. Do not apply either operation file as individual statements.

### Brochure table-name schema upgrade

Existing databases created with the misleading `crm_brochure_*` names must rename
those four DSH-owned tables and their indexes before deploying a Worker that uses
the `dsh_brochure_*` names. Inspect production without changing it using
`npm run db:upgrade:brochure-table-names -- production` (use `staging` for the
staging database). Every upgrade command requires the target environment
explicitly and prints the resolved account and database before applying.
The command accepts only an exact legacy schema or an exact current schema; it
rejects partial and mixed renames and verifies the rest of the DSH-owned schema.

This is a coordinated maintenance-window cutover. The old Worker queries the old
table names and will fail after the rename, while the new Worker cannot run before
the rename. Pause new CRM brochure render traffic and scheduled brochure job
processing, allow every queued, running or retrying brochure reservation to drain,
and keep that gate in place while running the upgrade. Pre-upgrade and
post-upgrade counts are separate reads and can race with a writer when traffic is
not quiesced.

Apply the production rename with
`npm run db:upgrade:brochure-table-names -- production --apply --maintenance-gate-confirmed`,
or append `staging --apply --maintenance-gate-confirmed` for staging. The explicit
gate flag records the operator's confirmation and the helper also refuses to run
while a reservation remains queued, running or retrying. Before the atomic D1 file import, the command
records a Time Travel bookmark and the row count of every affected table. It then
requires the exact current object names and definitions, unchanged row counts,
clean foreign keys, `PRAGMA quick_check`, and the normal canonical schema check.
Retain the bookmark and count receipt with the release evidence. Deploy the exact
matching Worker immediately after verification, verify brochure access and job
processing, and only then resume traffic and schedules. If verification or
deployment fails, keep the maintenance gate closed; do not retry, restore or
resume until the reported state, live Worker version and recovery bookmark have
been reviewed together.

### Eircode address cache schema upgrade

Before releasing the Eircode lookup Worker to an existing production database,
apply the additive D1 migration and run the production schema verifier.

```sh
node scripts/run.mjs wrangler d1 execute dsh-office-production --remote --file db/operations/add-eircode-address-cache.sql --config .wrangler.production.json
node scripts/verify-database.mjs production
```

The table starts empty and fills as staff resolve exact matches against the
active Property Price Register snapshot. Existing R2 cache objects expire
through snapshot cleanup. Keep the D1 table if rolling back the Worker so
its address evidence and prior revisions remain available.

### Agency email address schema upgrade

Existing databases created before the agency email address directory lack the
`estate_settings.email_addresses_json` column. Check production without changing
it using `npm run db:upgrade:agency-email-addresses -- production`. Apply the
additive upgrade with `npm run db:upgrade:agency-email-addresses -- production
--apply`. For staging, substitute `staging`. The command inspects the exact column definition and
is safe to repeat: a current database is verified and left unchanged. Before an
alteration it records a D1 Time Travel bookmark; afterwards it checks the column
again and runs the normal canonical schema verifier. Retain the bookmark with the
release evidence. Do not deploy the matching Worker until this verification
passes.

### Campaign version-scope schema upgrade

Campaign versions are unique within an organisation and CRM property. A D1 database created from the current schema therefore has `UNIQUE (organisation_id, property_id, version)` on `estate_campaigns`. An older database with `UNIQUE (property_id, version)` is incompatible: SQLite implements that table constraint with an automatic index which cannot be dropped or changed in place. Deployment preflight must report a different definition for `estate_campaigns` and stop before uploading the Worker. Do not add a second index, edit `sqlite_schema`, or claim the application-only change has upgraded an existing database; the obsolete automatic index would still reject otherwise valid cross-agency versions.

The approved production operation rebuilds the three campaign tables in place. The exact helper names and scope are recorded in [TABLE-APPROVALS.md](TABLE-APPROVALS.md). Do not use Wrangler's migration registry: it would add an unapproved `d1_migrations` table.

Before the rebuild, execute `db/operations/pause-estate-campaign-writes.sql` as one remote D1 batch. Its nine `BEFORE INSERT`, `UPDATE` and `DELETE` triggers block writes to campaigns, campaign files and approvals even from an HTTP request or Durable Object alarm that began before the pause. Record the IDs of currently enabled Estate agencies, set their `estate_settings.enabled` values to `0`, and confirm no Estate job is queued, retrying or running. Do not rely on disabling settings alone: an already-authorised request may have passed that check.

Run `npm run db:upgrade:campaign-version-scope -- production --apply --maintenance-gate-confirmed` (substitute `staging` for the staging database). The operator refuses unless all nine write guards exist, every Estate agency is disabled, no active job exists, no helper remains and the old constraint is present. It obtains and prints a fresh Time Travel bookmark, submits the rebuild as one D1 batch, then checks campaign/file/approval counts, helper removal, both storage-quota triggers, all nine write guards, foreign keys, D1's supported `quick_check` consistency result and the new constraint. The batch copies the two child tables before dropping them, avoiding `ON DELETE CASCADE` data loss, and leaves the write guards installed on the renamed canonical tables.

Let the normal deployment schema check pass, deploy the exact pushed release and complete signed-in campaign acceptance while writes remain paused. Then execute `db/operations/resume-estate-campaign-writes.sql` as one D1 batch and restore only the agency IDs that were enabled before the pause. Retain the Time Travel bookmark and count receipts with the release evidence. If migration or acceptance does not verify, keep the guards and agencies disabled while deciding whether to restore the bookmark; do not accept new writes first.

## Guided agency workspace pilot

Clean installations use `db/schema.sql` directly. Historical upgrade scripts are removed. Discard incompatible state before releasing the matching Worker; do not apply an older schema over current records.

List the pilot agency IDs in `estateGuidedOrganisations` in the deployment settings. The list defaults to empty. For voice intake, provision the `DEEPGRAM_API_KEY` Worker secret and enable voice intake for the pilot agency in its estate settings. The setting defaults to disabled. `estateVoiceDailyMinutes` controls the per-agency daily source-audio allowance and defaults to 120.

Wait for the Worker and estate container rollout to complete. With a pilot account, verify Today opens with the private container stopped. Complete a sale and a letting from property creation to approved download. Record and upload a representative property walkthrough, check the transcript against its source, and inspect the generated files. Test interrupted saves, a fresh sign-in, cross-device draft recovery and schedule delivery status before expanding the pilot.

To roll back the interface, remove the agency ID from `estateGuidedOrganisations` and disable new voice intake for that agency. Keep the compatible Worker, container and database schema so existing transcripts, drafts and jobs remain readable and recoverable.

The property social-video generator has a separate, default-empty organisation
allowlist and additional provider, media-licensing and human-review gates. Follow
[the social-video release and operations runbook](SOCIAL-VIDEO-OPERATIONS.md)
before configuring or enabling it. Ordinary guided-workspace enablement does not
authorise social-video activation.

## Email demo inbox

The hosted **dsh-email** backend uses the package version pinned in `packages/hosted-office/package.json` and its supported fetch adapter to supply a fixed estate-agency demo inbox. Google/Microsoft connections remain managed separately; this demo does not authorise or connect a real mailbox.

The container's authenticated gateway exposes an AgentMail-compatible read-only fixture under `/email-demo/v0/inboxes/inbox%40estate-demo.example.com`. It supports inbox listing, date/label filters, search and message reading. Other accounts and every mailbox mutation are rejected. The adapter must never forward demo credentials or messages to AgentMail or another external provider. Workspace epoch and membership checks apply before serving the data.

Authenticated organisation members can use `GET /api/email/mock/inbox` and `GET /api/email/mock/messages/:id`. The inbox returns ten messages per page and an optional `nextCursor`; pass that value as `?cursor=...` for the next page. Responses include `mock: true` and otherwise use the live email response format. Message IDs come from the inbox response, for example `mock-viewing-request`.

The twelve fixed examples cover viewings, offers, vendor feedback, conveyancing, lettings, maintenance, tenancy reviews, photography, BER appointments, valuations, surveys and key collection. All names, addresses and correspondence are fictional; sender addresses use `example.com`. Both endpoint formats share the fixtures in `apps/gateway/src/email-mock.ts`. The fixtures are served locally and immutable. The email plugin can learn fictional correspondents in its [private runtime address book](TABLE-APPROVALS.md#2026-11-21--private-email-address-book).

## Secrets

```sh
node scripts/keygen.mjs staging
```

This creates a mode-0600 `.secrets.staging.json` with a new encryption key and empty provider fields. Fill these locally, never in chat or tracked files:

| Secret | Purpose |
| --- | --- |
| `TOKEN_ENCRYPTION_KEYS` | JSON key ring: newest key first; each value is 32 random bytes encoded as base64url |
| `GOOGLE_LOGIN_CLIENT_SECRET` | Dedicated Google OAuth web client for Reagent sign-in |
| `GOOGLE_CLIENT_SECRET` | Optional Google delegated connector code/refresh exchange |
| `MICROSOFT_CLIENT_SECRET` | Optional Microsoft delegated connector code/refresh exchange |
| `DEEPSEEK_API_KEY` | Direct DeepSeek model proxy when `modelProvider` is `deepseek` |
| `OPENROUTER_API_KEY` | OpenRouter model proxy when `modelProvider` is `openrouter` |
| `LIVE_VOICE_OPENAI_API_KEY` | Optional OpenAI speech project key, required when the live voice pilot is enabled |
| `APPLE_PUSH_PRIVATE_KEY` | Optional APNs `.p8` signing key, required when native valuation Live Activities are enabled |

The deploy command uses Wrangler's JSON `--secrets-file`; it does not interpolate secret values into shell commands. Old encryption keys must remain in the ring until every live grant and short-lived OAuth state has been re-encrypted or expired. A missing old key makes its grants unreadable and requires reconnection. Keep the key ring backed up in your secret manager.

### Recovering an ignored deployment checkout

If the ignored local secrets file has been lost but the intended Worker still has its secrets, first reconstruct `deployment.<environment>.json` for that exact Cloudflare account, Worker, D1 database and R2 bucket. Set `preserveRemoteSecrets: true` only for this recovery case. Preflight then uses authenticated Wrangler access and the generated target configuration to list the deployed **secret names**. It never reads their values. Deployment fails closed if the Worker cannot be found, authentication fails or any required secret name is absent.

The local `.secrets.<environment>.json` may be absent or contain only secrets that should be rotated. Supplied nonblank values are uploaded; other required secrets are explicitly inherited by name from the existing Worker. A locally supplied `TOKEN_ENCRYPTION_KEYS` value is still validated before upload. Do not generate a replacement encryption key merely because the local file is missing: replacing the only live key makes existing encrypted grants unreadable.

After the secret backup has been restored and checked, return `preserveRemoteSecrets` to `false`. New environments must use a complete local secrets file and cannot use this recovery path because there are no remote values to inherit.

## Live voice pilot

The pilot defaults to off. Use matching gateway and workspace container
releases. To enable the pilot for approved users, set
`liveVoiceOrganisations` in the deployment configuration and supply
`LIVE_VOICE_OPENAI_API_KEY` in the target secret store. Use a speech project with
appropriate provider retention and spending limits. Check the configured
reasoning model’s retention separately before authorising real agency data.

To enable valuation Live Activities, add `pushKeyId`, optional `pushTeamId`,
and `pushEnvironment` under `nativeIOS`, then provide
`APPLE_PUSH_PRIVATE_KEY` through the encrypted Worker secret flow. Use an APNs
key authorised for the Reagent bundle. The gateway publishes to the
`<bundle-id>.push-type.liveactivity` topic and advertises the capability only
when the complete APNs configuration parses. Production is the default APNs
environment, including TestFlight. Verify signing entitlements and exercise
delivery with a fixture. Production diagnostics can inspect delivery from
existing authorised work.

The pilot allows 40 starts per private workspace each UTC day. A start can
run live audio for up to ten minutes. Foreground workspace lookups have a
12-second deadline. Ending capture releases the call while the workspace
continues any job it has accepted into a saved conversation. Run
`npm run test:live-voice` for the synthetic Harness integration proof and the
live voice Playwright spec for the browser control flow.

After a gateway release, verify the authenticated browser and native WebSocket
upgrades have the expected `X-Office-Live-Voice-Owner-Release` header. Close
the sockets without sending `start`. This checks the actual workspace handler
without contacting the speech provider. During a deferred Durable Object
update, a version mismatch returns a retryable `503`. Existing calls can
finish on their current handler.

Review the next 20 ordinary pilot calls before widening `liveVoiceOrganisations`.

Generic saved voice tasks require the hosted voice draft policy. Deploy the hosted
container with that policy before setting `liveVoiceSavedWork` to `true` in the
deployment settings. The workspace verifies policy support before submitting a
saved task. Voice valuations use the existing report workflow independently.
Use `live_voice_release_mismatch`, `live_voice_eircode_recovery`,
`live_voice_turn_timing` and `live_voice_transcript_status` to check version
agreement, recovery, speech-end-to-audio timing and saved transcript
finalisation. A wrong property confirmation, duplicate job or stale admission
requires removing the affected organisations from the pilot and deploying the
gateway directly. Keep the last verified compatible Worker version for rollback.

Use synthetic audio and local provider fixtures for release testing.
Cover microphone permission, interruption, backgrounding and Bluetooth where
the local fixture supports device playback. Verify transcript disclosure,
ordered speakers, partial-capture status and deletion, and that disabling
live voice for an organisation prevents new calls and transcripts
(transcription itself has no per-call opt-out). Use the fixture to check To-Do handoffs and
call closure while accepted work settles. On the deployed service, inspect
capabilities and existing authorised history without starting a test call.
Clear the organisation allowlist to disable new connections.

## Model provider

Set `modelProvider` to `deepseek` for direct DeepSeek or `openrouter` to proxy through OpenRouter. The OpenRouter default is `deepseek/deepseek-v4.1-flash-1017`. Use an identifier supported by the deployed gateway when overriding `openrouterModel`. The Worker maps the Harness model request to the selected upstream model.

Set `openrouterReasoningEffort` to pin the reasoning effort for workspace requests to an OpenRouter model that supports it. Accepted values are `low`, `medium`, `high`, `xhigh` and `max`. Omit the setting to use the Harness request's reasoning controls.

Only the selected provider's API key is required in full mode. The key remains in the Worker and is never passed to the workspace container. Changing providers requires updating the deployment setting, confirming the corresponding secret is configured, and repeating streaming, cancellation, quota and error-path checks against local provider fixtures.

### Web search and fetch

When OpenRouter is selected, the Worker adds OpenRouter's server-side `searchExa` and `fetchOpenRouter` tools to each model request. No separate Exa, browser or fetch API key is needed. OpenRouter executes the tools and charges their use against the configured OpenRouter account's credits; review its usage and pricing before customer rollout. Direct DeepSeek mode does not add these OpenRouter tools.

The gateway permits at most three searches and five fetches in one model request, with eight server-tool calls combined. Fetched content is capped at 16,000 tokens. These are request-level bounds, not daily allowances; the organisation's normal model-request quota still applies. OpenRouter usage counters may not report search and fetch identically, so acceptance should verify returned evidence and account usage rather than depending on one counter alone. See the OpenRouter documentation for [web search](https://openrouter.ai/docs/guides/features/server-tools/web-search) and [web fetch](https://openrouter.ai/docs/guides/features/server-tools/web-fetch).

### Model request diagnostics

The Worker records metadata-only start and terminal entries for model requests. A generated diagnostic ID links the entries, while the session correlation value is hashed. Entries include the effective provider, upstream model, hosted-tool availability and provider-reported search/fetch counts; they exclude prompts, tool arguments, source URLs, credentials and raw session IDs. An observed OpenRouter `message_stop` is labelled completed only after the streamed client-tool inputs are valid JSON objects. Malformed tool input is recorded as a failed terminal event with its tool-call count and without its arguments; the hosted runtime retries that model step once before surfacing the failure. EOF on an uninspected legacy stream is labelled transport-finished, and an empty or prematurely closed inspected stream is labelled incomplete. Safe response headers expose the diagnostic ID and effective provider/model/tool configuration to the authenticated runtime.

These diagnostics live in Worker logs and are not inserted into the versioned conversation event stream or session ZIP. Use the diagnostic ID when correlating a reported failure with Worker logs. Do not infer that a tool succeeded from a start record alone; use the terminal provider-reported executed counts and the cited output.

Web access does not relax the workspace network boundary. The Container still has internet access disabled and can reach only the Worker-owned `office.internal` handler; provider credentials remain in the Worker. Test attempts to contact arbitrary public hosts and metadata addresses directly from the Container as part of release acceptance.

## Automation tasks

The hosted Harness profile includes the native Automation UI and schedule tool. A user can create a one-off or recurring task manually from the Automation dropdown, or ask the assistant in chat to schedule it. Task definitions and their next occurrence are saved with the workspace's durable native state, rather than only inside the running Container.

The Workspace Durable Object mirrors the earliest active occurrence into a wake callback. When it becomes due, the callback starts the authorised workspace even if its Container stopped after the idle timeout, allowing the native scheduler to deliver the task. Schedule edits, pauses and deletions reconcile that callback; a failed start leaves a bounded retry watchdog rather than a tight retry loop. Scheduled model work remains subject to membership checks, model quotas, task limits and OpenRouter credit availability.

Before release, create both a near-term one-off task and a recurrence from the UI, then create another through chat. Stop the Container before each due time and confirm it cold-starts, runs once, persists the resulting conversation/files and advances or completes the schedule correctly. Also verify pause, edit, deletion, an upstream failure, revoked membership and quota exhaustion. A browser-visible schedule alone does not establish that cold-start delivery works.

## Reagent sign-in through Google

Successful Google sign-in queues an immediate workspace warm
start for the signed-in user and selected organisation. Sign-in waits only for
the durable enqueue, not container readiness; enqueue or startup failures do not
invalidate the session. The wake callback rechecks session expiry, ownership,
organisation and current membership. Explicit Stop cancels a pending warm start.
Sign-ins awaiting an organisation choice do not warm an arbitrary workspace.
Warming uses the same 30-minute idle policy and does not create a new
conversation or submit a prompt.

Use a dedicated Google Auth Platform web client in the production Khimba project. Register the exact callback `https://reagent.khimba.ai/auth/callback/google`. Set the public client ID as `googleLoginClientId` and store its secret as `GOOGLE_LOGIN_CLIENT_SECRET`. Sign-in requests `openid email profile` and uses PKCE, a browser-bound one-use state and nonce. Google Workspace data access uses separate connector credentials.

Sign-in uses existing verified Google subjects or a new invitation. Legacy identity transfers are no longer supported.

Google Workspace and Microsoft 365 connectors use separate consent flows. The landing page marks Microsoft sign-in as **Coming soon**.

Create the first organisation and owner invitation after initialising D1:

```sh
npm run bootstrap -- production --email owner@company.com --name "Company"
```

This creates a local organisation and a seven-day private invitation. It prints the link and sends no email. Each invocation creates a new organisation; use the team UI for invitations to an existing organisation.

The recipient opens the private link and chooses **Continue with Google**. First enrolment requires the unexpired single-use invitation and the same verified Google email. Treat the invitation link as an access credential. Later logins use the exact Google issuer and subject.

The app issues an opaque eight-hour local session. Sign out invalidates that DSH session and closes workspace streams; it does not sign the user out of Google. Removing a member immediately revokes their local access and stops their workspace. Disabling a Google account alone does not instantly revoke an already-issued DSH session. Use local member removal for immediate revocation.

Implementation references: [Google OAuth web-server flow](https://developers.google.com/identity/protocols/oauth2/web-server) and [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect).

## Optional Google Workspace connector

Create a web application OAuth client and enable Gmail, Calendar, Drive, Docs, Sheets and Slides APIs. Add `https://<account-host>/connections/google/callback` as an exact redirect URI. Configure consent branding and the approved beta users/domain. Keep the app's testing/production consent status explicit.

The UI requests the selected capabilities and previously confirmed permissions for the same organisation. Google project-wide incremental authorisation is disabled. Existing Google connections without organisation-specific consent must reconnect and select their capabilities again. The flow requests offline access, uses PKCE and requests `openid email profile` for identification. Google restricted scopes can require OAuth verification and a security assessment.

The gateway offers fixed search, read, export and download operations. Disconnect blocks access for the selected organisation and removes the stored grant. Users can remove provider consent across all organisations in their Google Account.

## Optional Microsoft 365 connector

Register a confidential web application with exact redirect `https://<account-host>/connections/microsoft/callback`. Use an organisations-only or specific-tenant authority. Set delegated permissions, not application permissions:

- Base identity: `openid email profile offline_access User.Read`.
- Optional capabilities: `Mail.Read`, `Mail.Read.Shared`, `Calendars.Read`, `Files.Read`.
- Administrator-selected SharePoint: `Sites.Read.All`, subject to the customer's consent policy.

Shared mailbox reads use the signed-in staff member's delegated grant and only owner-configured agency addresses. Each staff member still needs Exchange access to the corresponding shared mailbox; an agency setting never grants provider access. No `Mail.Send` or `Files.ReadWrite` permission is requested. Excel files are downloaded and analysed locally; Graph workbook operations that demand write permission are intentionally excluded. Refresh-token rotation is persisted atomically. Concurrent refresh requests share a single exchange, and disconnect prevents a late refresh from resurrecting a grant.

Microsoft disconnect removes app-side access and stored tokens. There is no general delegated-token revocation endpoint used here; the user/admin must remove provider consent in Microsoft to revoke that external grant as well. The UI says this explicitly.

## Build and deploy

Put the [pinned SwiftLint version](../apps/ios/README.md#lint) on your PATH before
running the repository checks or the local deployment script.

```sh
npm ci
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install --requirement requirements-lint.txt
npm run check
docker build --platform linux/amd64 -f runtime/Dockerfile.base -t dsh-office-runtime-base:local .
docker build --platform linux/amd64 -f runtime/Dockerfile -t dsh-office:beta .
docker run --rm --platform linux/amd64 dsh-office:beta python3 runtime/verify-office.py
npm run db:verify -- staging
npm run preflight -- staging
npm run deploy:staging
```

The install hook applies a digest-pinned local fix for picomatch CVE-2026-112366
to the dependency and the copies bundled with Harness and Playwright. Until a
fixed upstream release is available, repeating extglobs match literally. The
upstream package version still appears in `npm audit`. Run
`npm run check:picomatch` to verify the local fix.

Use separate settings, secrets, OAuth apps and storage for production. Run `node scripts/deploy.mjs production` only after staging acceptance. The deploy prints the resolved account, database and origin and asks you to type the database name before uploading; pass `--confirm-production` to skip the prompt in a scripted run. Both staging and production builds enforce the reviewed browser-operation policy, so a production rebuild cannot silently select the unrestricted policy variant. Promote a qualified immutable image digest when the deployment workflow supports it; matching build flags do not by themselves prove image identity. `npm run build` checks Worker bundling without publishing. Deployment requires Docker and an authenticated Cloudflare CLI with Workers, Containers, D1 and R2 permissions.

`npm run check` starts with `check:tables` and `check:ownership`. Every new table name
requires explicit user approval recorded in [TABLE-APPROVALS.md](TABLE-APPROVALS.md).
New or relocated storage declarations
and changes to the legacy property write surface require review against
[`DATA-OWNERSHIP.md`](DATA-OWNERSHIP.md). Do not regenerate the ownership inventory
merely to pass deployment; document the authority and migration impact first.

CRM is the only property and People authority. Clean installations use its current
records directly. The retired local property master must be absent; schema
preflight rejects it. Historical data import and cutover tooling are removed.

If Docker stalls while obtaining a **public** base image and a `docker-credential-desktop get` process is stuck, repair/unlock Docker's credential helper or use a task-specific empty Docker configuration for the public pull. Do not overwrite the user's global Docker configuration. Cloudflare image publishing still requires the intended account credentials.

## Office navigation and launch intents

The account app separates Work, Files, Scheduled tasks, Connections and Settings. Work shows recent conversations with Resume and draft starters; Settings contains appearance, organisation/team administration and deletion controls. Files distinguishes generated deliverables from source and attachment files. Google and Microsoft connector setup guidance does not enable OAuth by itself.

A launch may carry a saved session ID, a new-task draft, or a destination such as Scheduled tasks or Properties. The gateway verifies saved-session ownership and stores the intent server-side so prompts stay out of redirect URLs. The browser reads the intent through `POST /office-launch-intent` and acknowledges it with `DELETE /office-launch-intent` after navigation and draft preparation succeed. Reloading can retry an intent that remains pending.

`GET /office-context` supplies the authenticated account URL and effective appearance without starting a Container. The client refreshes appearance on focus, visibility and every 30 seconds while visible. Account runtime status refreshes every 15 seconds while the Work page is visible and idle. An idle running Container is labelled Idle; Stop appears only while a task is active.

Settings → Workspace troubleshooting provides a restart action. It flushes saved state, stops active work and opens a fresh Container. Use it after a completed image rollout if an existing workspace still serves the prior client. Appearance changes do not require a restart.

The hosted package now includes a browser client. `npm run build` must emit its classic ModuleLoader bundle before the Container image is built. Native workspace branding and navigation changes require that rebuilt image; account HTML/CSS and gateway changes alone are insufficient. The scheduling presentation uses the pinned native scheduler's controller, validation and persistence, with an office-specific wrapper. Native `ui-schedule` activation is disabled to prevent duplicate registration; its browser module is loaded by the hosted client. Requalify this wrapper when upgrading the pinned Harness release.

## Release acceptance

Use local provider fixtures for all automated and manual release gates. Do not
submit test prompts or create billable model, voice, transcription, vision or
generation jobs on staging or production. Check provider configuration by
secret name and use read-only production checks for routing, rollout, account
access and existing artefacts. A live diagnostic that incurs provider costs
requires a separate explicit request and never gates a release.

Historical verification is recorded in `docs/VALIDATION.md`. Complete the
access checks with two invited users in different organisations before customer
release. Verify direct Google sign-in separately from workspace and connector
checks.

1. Real Google login and local logout, repeat sign-in behaviour, verified-email enforcement, invite email mismatch, expired/replayed invitation and local member removal. Verify that a different Google subject or a token for another client cannot take over an existing account. Confirm an explicitly migrated user resumes the same workspace. No public signup gains workspace access.
2. For each enabled office connector, exercise real consent, mail/calendar/file search, source links, download, refresh after expiry, partial consent, user-revoked consent and reconnect to a different office account. No write/send scope may appear.
3. In a local fixture, request an Office deliverable using an uploaded or connected source. Reopen the DOCX/XLSX/PPTX/PDF, inspect layout, verify a spreadsheet formula, download it and confirm source files were unchanged.
4. Stop/restart and destroy/recreate a Container. Confirm complete ordered history and generated files restore. An interrupted task must be shown as interrupted rather than automatically restarted or billed again.
5. With a local model fixture, use the native Stop control during a model stream and a tool call; then use the account Stop control. Confirm upstream cancellation, no continuing job and a usable saved conversation. Confirm 15-minute run and daily model quota rejection.
6. Attempt cross-user/cross-organisation file/session URLs and replay a workspace ticket on another host. Try fetching an arbitrary external host, metadata address and provider API directly from a Container. Only `office.internal` should succeed.
7. Delete a file, a conversation and all workspace data. Verify missing R2 objects/history, no stale cache restoration and a fresh empty workspace. Review the hourly deletion retry if an R2 deletion was transiently unavailable.
8. Review account and native UI at 1440, 768 and 390 pixels, keyboard navigation, reconnect state, upload failures and empty states. Exercise files near the 50 MiB limit, including simultaneous uploads, against the actual Worker memory limit. Confirm wildcard TLS on workspace hosts and absence of browser console errors.
9. Confirm idle containers stop, the account page does not start a container, and no logs contain prompts, message bodies, token values or document content.

## Managed lettings opening position

The supporting ledger uses the official books, verified bank-account opening
balances and reviewed CRM documents as sources. Prepare each account and
client matter under **Properties → Tenancies → Set up bank accounts and client
matters** before importing its opening allocations. Record any unexplained
difference in the cutover work and resolve it before activation. CRM requires
the sum of each client bank's matter and unallocated balances to match the
verified bank opening balance exactly.

An administrator imports the source manifest from **Properties → Tenancies →
Review ledger opening balances**. The manifest contains the cutover date, one
entry for each allocation and the reviewed evidence references. Use **File reviewed
opening evidence** in the account setup to file the PDF and copy the exact CRM
reference into the manifest. Values use EUR cents. Every non-zero bank
opening balance requires a document owned by that bank account. A matter
allocation cites reviewed evidence from its bank account or client matter.

```json
{
  "effectiveDate": "2026-11-01",
  "allocations": [
    {
      "kind": "matter",
      "bankAccountId": "client-bank-id",
      "matterId": "client-matter-id",
      "amountCents": 1000000,
      "evidence": [
        {
          "source": "legacy_client_ledger",
          "sourceRef": "opening-client-ledger.pdf",
          "digest": "CRM document digest",
          "verified": true,
          "documentId": "reviewed-opening-ledger-document-id",
          "documentVersion": 1
        }
      ]
    }
  ],
  "rentReceivableScopes": [
    {
      "tenancyId": "managed-tenancy-id",
      "tenancyRevision": 3,
      "matterId": "client-matter-id",
      "bankAccountId": "client-bank-id",
      "reviewedThrough": "2026-11-01",
      "evidence": [
        {
          "source": "legacy_rent_receivable",
          "sourceRef": "legacy-rent-roll.pdf",
          "digest": "CRM document digest",
          "verified": true,
          "documentId": "reviewed-opening-receivable-document-id",
          "documentVersion": 1
        }
      ]
    }
  ],
  "rentReceivables": [
    {
      "chargeId": "managed-tenancy-id:rent:12",
      "chargeRevision": 1,
      "tenancyId": "managed-tenancy-id",
      "tenancyRevision": 3,
      "matterId": "client-matter-id",
      "bankAccountId": "client-bank-id",
      "periodStart": "2026-10-01",
      "periodEndExclusive": "2026-11-01",
      "dueDate": "2026-10-01",
      "originalChargeCents": 120000,
      "amountDueCents": 45000,
      "evidence": [
        {
          "source": "legacy_rent_receivable",
          "sourceRef": "legacy-rent-roll.pdf#october",
          "digest": "CRM document digest",
          "verified": true,
          "documentId": "reviewed-opening-receivable-document-id",
          "documentVersion": 1
        }
      ]
    }
  ],
  "evidence": [
    {
      "source": "bank_statement",
      "sourceRef": "opening-client-bank.pdf",
      "digest": "CRM document digest",
      "verified": true,
      "documentId": "reviewed-bank-statement-document-id",
      "documentVersion": 1
    }
  ]
}
```

A different administrator checks the exact batch and evidence against the
official books, records an approval, then reviews and confirms ledger activation.
Replacing an opening batch before activation requires fresh independent
approval. Retain the dated source manifest and the cutover mappings. Keep the
legacy system read-only and compare a parallel close to the official books
before releasing the first live statements.

The opening allocation is client cash held at cutover. It is not a rent
receivable and must not be used to manufacture a receipt. Put each verified
pre-cutover arrear in `rentReceivables`, bound to the exact existing rent-charge
record and revision, managed-tenancy revision, landlord matter, client bank,
closed historical period, original charge and amount still due. Its evidence
must be a reviewed accounting document owned by that exact client matter and
use the `legacy_rent_receivable` source. The independently approved opening
digest covers these references. The opening creates no bank or client-control
journal; only a later approved bank row can allocate cash to the receivable.
Also include one `rentReceivableScopes` entry for each tenancy whose closed
pre-cutover periods were reviewed. Only that explicit, evidenced tenancy scope
allows a historical charge omitted from `rentReceivables` to be treated as
settled. An empty or absent scope never clears an arrear by omission.

Use **Import and review a bank statement** to file the accounting PDF and
import its row manifest. The manifest contains the `periodStart`, `periodEnd`,
`openingBalanceCents`, `closingBalanceCents`, `completeStatement` and `rows`
fields. Each row has a `transactionDate`, `description`, exactly one positive
`debitCents` or `creditCents`, and the reported `runningBalanceCents` and
`sourceTransactionId` when available. Preserve source order. Staff download the
PDF, attest the rows and then approve or reject the import before reconciliation.
Use **Download correction manifest** when the extracted rows differ from the
PDF. Keep each existing row ID and set the order to match the PDF, then load the
updated manifest, check the displayed rows and attest them. A wholly rejected
statement can be reopened against the original PDF while all its rows remain
unused. Reopening retains the same import and resets the attestation.
When an approved client bank credit has no confirmed beneficiary, use **Hold a
client receipt pending allocation**. The supporting ledger records the bank
credit and an equal unallocated liability from that single approved row. It
adds no funds to any landlord's distributable balance. To allocate it once the
beneficiary is confirmed, select the held row from the tenancy's receipt
workflow and enter the date entitlement was verified. The allocation moves
the liability to the reviewed client matter, keeps any residual unallocated
and retains the original statement link.

Use **Record a bank return** on a tenancy to match a later approved bank debit
or credit to the original reconciled movement. If the rent has already been
paid out, first record the evidence that the bank returned the landlord
payment. Then record the returned tenant receipt, reconcile the later period
and release a linked correction to the original statement.

A landlord statement release is tied to the exact preview. If the reviewed
reconciliation or statement contents change, open a fresh preview before
releasing it. Complete any correction to the preceding period before carrying
that period’s closing balance forward. A statement requires the established
client matter and a reconciliation covering the tenancy’s activity in one
client bank. Review tenancies with activity across multiple client banks in
the official books.

After evidenced checkout, **Record a protected deposit refund** matches the
full refund already paid to the named tenant to a later approved bank debit.
File the reviewed refund proof before matching it. Partial refunds, split
entitlements and unresolved disputes require review in the official books.
Use **Financial closure** to record which client matter, bank accounts and
clean reconciliations prove that the tenancy's balances are settled. Ending
occupation and closing the tenancy's finances are separate decisions.

Use **Review landlord tax and NLWT** to record the applicable treatment and
retain the receipt, withholding, Revenue acknowledgement and remittance
references where the agency operates withholding. The staff workflow records
the external remittance and matches it to an approved bank debit. Released
statements show the withholding and remittance separately from rent paid to
the landlord.

For a fixed fee authorised by the signed landlord mandate, use **Fixed agency
fee evidence** to file the furnished fee statement and match the external
transfer to its exact approved client-bank debit. A different administrator
reviews and records the client ledger posting. The gross fee reduces the rent
available for distribution. The statement shows the fee and its VAT component.
The agency continues to record office income and VAT in its official books.

Use **Record bank timing items** within reconciliation to file the reviewed
PDF and add the signed amount for the selected period. CRM checks exact
document versions and their relationship to the account. A timing item
adjusts the reconciliation difference and appears in its PDF and CSV.
It creates no bank or client-ledger journal. Clear it through later
reconciliation evidence before releasing the landlord statement.

Before enabling an existing-agency pilot, record the results of these checks:

1. an unexplained opening difference cannot activate the ledger;
2. replaying an interrupted opening preparation creates no duplicate balance;
3. a timing item creates no cash or client-control posting and is exported with
   its exact evidence version and digest;
4. the first live statement cannot release from a reconciliation with a timing
   item; and
5. the residential and commercial parallel-close totals equal the agency's
   official books for the exact cutover date.

The direct administrator `monitoring.status` operation returns managed lettings
counts for overdue recorded mandates and filings, buyer upload queues and scan
failures, identified unallocated bank rows and released statement corrections.
The existing reconciliation-difference count covers the supporting ledger.

Run the local browser rehearsal with
`PLAYWRIGHT_CHROMIUM_CHANNEL=chrome npm run test:frontend:crm`. It uses
synthetic records, the local DSH gateway and CRM Worker, and independently
verifies opening preparation and activation, allocation of a single bank
receipt and the supporting reconciliation exports. For local runs, set
`CRM_REPO_ROOT` to an installed CRM checkout. On pushes to `main`, the first
browser shard checks out the pinned CRM revision using the read-only
`CRM_QUALIFICATION_SSH_KEY`, installs its locked dependencies and runs the same
suite. Pull-request runs use the standalone browser checks.

## Managed lettings and buyer portal pilot

Configure each CRM portal independently. The respective
`CRM_BUYER_PORTAL_ENABLED`, `CRM_LANDLORD_PORTAL_ENABLED` and
`CRM_TENANT_PORTAL_ENABLED` settings require exact agency IDs in
`CRM_BUYER_PORTAL_AGENCIES`, `CRM_LANDLORD_PORTAL_AGENCIES` and
`CRM_TENANT_PORTAL_AGENCIES`. Separate IDs with commas. The website must also
enable its corresponding account feature and authenticate to CRM as a site
registered for the agency. Account-deletion revocations continue while a portal
is disabled or its agency is removed from a pilot list.

Buyer uploads additionally require `CRM_BUYER_PORTAL_UPLOAD_ENABLED` and a private
CRM processor image built with `CRM_BUILD_BUYER_SCAN_DATABASE=1`. Build with a
fresh signature layer and qualify a valid and invalid PDF in the isolated
container before enabling uploads. The runtime has no internet access and
refuses to scan when the build's signature refresh marker is more than seven
days old. Rotate that image before its signature window closes. A failed
scan leaves the evidence unreadable and is counted in administrator monitoring.
The CRM deployment configuration generator accepts a `managedPortals` setting
with separate `buyerEvidence`, `landlordStatements` and `tenantAccounts` agency
lists. Setting `buyerUploads` on a buyer pilot also prepares fresh scanner
build arguments. Generating the configuration leaves the deployed services
unchanged.

In the agency website production configuration, the corresponding flags are
`WEBSITE_BUYER_EVIDENCE_ENABLED`, `WEBSITE_LANDLORD_PORTAL_ENABLED` and
`WEBSITE_TENANT_PORTAL_ENABLED`. Each enabled portal requires website accounts.
`WEBSITE_BUYER_EVIDENCE_UPLOAD_ENABLED` also requires the buyer evidence flag.
Before enabling a flag, compare the reviewed website site ID and CRM agency
registration with the appropriate CRM pilot roster. A site outside that roster
cannot access the portal.

Before issuing a portal invitation, open the individual’s record in People
and use **Review email for portal access** to confirm the exact address with
that person. Mark a previously confirmed address as disputed when its ownership
is challenged or before replacing it on the People record. The portal checks
that review again when serving the resource. Confirming an address again
requires a fresh invitation, and restoring an older CRM backup does not
reactivate the old invitation.

Before releasing live statements, rehearse the cutover with the actual agency's
reviewed opening sources, keep the legacy ledger read-only, and compare one
residential and one commercial close with the official books. Keep features
disabled for agency scopes requiring unsupported financial treatment or
authority arrangements.

## Retention, deletion and recovery

### Office conversation and brochure workflow

The hosted persona lives in `runtime/persona.mjs`. It prioritises the latest direct user instruction (including exact-response and no-tool requests), distinguishes current capabilities from historical availability, and keeps completion messages focused on finished files. This guidance supports model behaviour; it is not a guarantee that arbitrary model outputs comply. Use a recorded or synthetic failed turn followed by an exact-response instruction when changing models or history adapters.

The pinned Harness retry mechanism now recognises `STREAM_CLOSED`, with at most two automatic retries of the failed model step and a 1–2 second base backoff. Completed local tool results remain in the durable checkpoint; retrying the model request does not replay them. Provider-hosted read-only web tools may be requested again and still count towards usage limits. This does not automatically restart a task after container loss or bypass explicit cancellation. The `SessionRecoveryGuard` cancels a pending interrupted-stream retry when new user input arrives, preserves that input and wakes it through the loop's runtime-context path. Per-session gateway run start/end operations are serialised so an old cancelled turn cannot close the replacement run's lease.

After building, run `npm run test:session-recovery` for the real-harness fault fixture (ports 8080 and 8799 must be free). It exercises a completed file side effect followed by a truncated stream, automatic recovery, user steering after a truncated stream or HTTP 429, prevention of a stale tool call and explicit cancellation. The fixture uses synthetic inputs and requires no provider credentials. Estate brochure layout and font checks run through `npm run test:estate-runtime`.

Brochure requests use the Estate Agents plugin and its `estate-brochure` skill in `packages/estate-agents/skills`, including common misspellings such as ‘brocheur’. The Create a brochure starter opens Properties. Staff start a draft from the open property page using the confirmed facts and approved brand. CRM property brochures use the saved order of flagged photos, with optional room captions. Staff activate brands and approve campaigns in the UI.

The Estate Agents package registers four read-only native tools for Marketing Studio. `estate_brochure_context`, `estate_brochure_property`, `estate_brochure_status` and `estate_brochure_campaign` call an allowlisted `office.internal/estate-agents` bridge. The bridge derives identity from the current workspace and rechecks active agency membership before delegating to the Estate API.

The hosted deliverables client wraps the pinned native plugin's dictionary registration. Preview, download, changed-file review and file actions remain native. The hosted copy directs users to previews and Files instead of explaining the absence of a desktop. Like the scheduling wrapper, native `ui-deliverables` activation is disabled to prevent duplicate registration, and the build includes its browser factory. Requalify both wrappers when upgrading Harness.

Authenticated `GET /office-context` now includes `capabilities.webSearch` and `capabilities.webFetch`; Advanced displays these configured states. They report whether the current gateway configuration enables those features, not provider reachability or the success of a previous request. No provider credentials are included.

Saved content is retained until the customer deletes it. Native upload attachments are persisted before their owning message is acknowledged. Session events use ordered SQLite transactions and idempotent identical retries; model/tool dispatch checkpoints fail closed if persistence fails. Files are saved at tool completion and turn completion. Unacknowledged partial output at the instant of a crash may be lost.

File deletion stops the runtime, removes all saved versions under that filename and deletes R2 objects. File tombstones prevent a stale flush from recreating deleted bytes. Conversation deletion removes its log and related cached UI records. Full workspace deletion tombstones the instance, deletes saved objects/history and permits a new empty workspace ID on the next visit. Audit records contain action IDs and outcomes, not document content; they are retained separately. Backups and provider retention are governed by their own policies and are not claimed to be instantly erased.

On model/provider outage, keep saved work and show an actionable retry/reconnect state. Do not turn failures into a fallback provider call without customer disclosure. For an identity or broker incident, remove the affected membership/connection first, stop its container, then rotate the relevant secret and review metadata-only audit entries. Never copy tokens or source contents into an issue.

Record the deployed Worker version and image digest so a rollback can restore the matching application builds. Requalify saved sessions when changing the pinned Harness release.

Deploy the picomatch guard with a full container rollout so existing runtime
dependencies and the served browser bundle are replaced. Once valuation
review writes have begun, roll back only to a Worker that understands the
approval fields and still requires browser approval. Earlier Workers use a
strict reader for the older valuation format and can fail to load new state.

## Website editorial cutover

Release Reagent and the website's compatibility readers before enabling
editing. In `deployment.<environment>.json`, register the exact HTTPS website
origin under `websitePublicOrigins`. Use a separate random base64url credential
for each site. Add the site-to-credential JSON map as the
`WEBSITE_EDITOR_CLIENTS` secret and install the matching credential on the
website Worker as `WEBSITE_EDITOR_CLIENT_SECRET`.

In staging, enable and qualify News in both projects. For production, enable
the website News flag before setting the site's Reagent `websiteEditorAreas`
entry to `["news"]`. This enables the News link and staff authoring on the
website. Follow the same sequence for Pages after qualifying fixed-template copy
and legal-page drafts, updating the Reagent entry to `["news", "pages"]`.
Keep the site-to-origin and area entries when pausing the editor. Set
`websiteEditorPaused` to `true` for a Reagent-wide pause or disable the specific
website Worker feature flag for a single editorial area. Both preserve the
publication pointers. After any `fixed-v1` draft exists, select rollback
releases of both projects that can read that content format.

## Consumer website News media

News hero-image upload fails closed unless `WEBSITE_MEDIA_MAX_STORAGE_BYTES` is
set to a positive per-organisation byte limit. Do not copy the Estate asset
quota or infer this value from R2 capacity. Measure the accepted historical
image set and the shared production bucket, review the migration headroom, and
record the chosen limit in the release evidence before enabling uploads. The
historical import remains blocked until that measurement and editorial image
rights and alt-text review are complete.

When a reviewed release changes only Worker code and must leave both configured
Container applications untouched, run `node scripts/deploy.mjs production
--worker-only --confirm-production`. This passes Cloudflare's `--containers-rollout none` option and
therefore skips container image build, publication and instance rollout. Omit
the flag for every ordinary release: the default deployment behaviour continues
to publish and roll out effective Container changes.

Before a Worker-only upload, the release script checks that the current gateway
reports the same Harness pin as the checkout. Use a matching checkout for a
Worker-only fix, or qualify a full container release when changing the pin.
To repair a stale or unavailable `/health`, verify the Harness version in both
active container images independently, then append
`--verified-current-harness <version>` to that Worker-only command. The supplied
version must match the checkout’s pin.
Full releases use the checkout’s pin, including when rolling back.
After any upload, `/health` must report the expected release ID and the Harness
pin from `upstream.lock.json`. Verify running container images through Cloudflare
when checking the container rollout.

### Cloudflare Workers Builds production releases

Workers Builds can build the Linux image away from the developer's Mac. Run the relevant tests locally before committing. GitHub Actions runs the full `npm run check` (including the ownership guard), browser shards, the runtime suite and the iOS test job on pull requests and pushes to `main`. Wait for all four jobs (`check`, `browser`, `runtime`, `ios`) on the exact commit pushed to `main`, then promote that same commit to the protected `release/production` branch. GitHub requires the `check`, `browser`, `runtime` and `ios` checks from GitHub Actions on production-branch updates, including updates by administrators; verify these branch-protection settings in GitHub (they live outside the repo) whenever jobs are renamed. Do not enable preview builds for this production Worker.

The repository check and all four file-level Playwright shards run on macOS. The shards cover Chromium, WebKit and iPhone with one test worker per runner. Browser-policy and workspace acceptance checks run once, on the first shard. The stable `browser` job aggregates all four shards and fails if any shard fails, is cancelled or is skipped; branch protection and the exact-commit release gate continue to require `browser`.

`runtime/Dockerfile.base` contains Node, Python, system tools, fonts and the locked production npm and Python dependencies. Workers Builds fingerprints that recipe, the dependency lockfiles and workspace manifests, then reuses the matching versioned image from the Cloudflare registry. A missing version is built and published automatically; registry or authentication errors stop the release. The application image uses the resolved immutable base digest and adds application bundles, skills and runtime patches. Fresh builders download the base instead of reinstalling its dependencies.

Dependency or toolchain changes create a new base fingerprint. To refresh operating-system packages without a lockfile change, update the refresh comment in `runtime/Dockerfile.base` and release normally. Local full deployments prepare the local base before building the application image; Worker-only releases need no base image.

Workers Builds installs npm dependencies automatically. `.node-version` and `.python-version` pin the same Node and Python versions as repository CI. Set the build command to empty and the deploy command to `node scripts/release-checks.mjs && node scripts/workers-build.mjs`. The separate first command prevents a build of an older commit without the gate from deploying. Deployment does not install browser test dependencies or repeat the full repository checks.

The Workers Builds secret `DSH_DEPLOYMENT_SETTINGS_JSON` holds the production deployment settings, with `environment: "production"` and `preserveRemoteSecrets: true`. Keep provider and encryption secrets in the Worker, not in this build setting; preflight checks their names. `DSH_GITHUB_ACTIONS_READ_TOKEN` must be a fine-grained GitHub token scoped to this repository with Actions read access. Rotate it before expiry. The deploy entrypoint requires Workers Builds to be running the exact checkout from `release/production`, checks GitHub for a successful `Repository checks` push run on `main` for that commit, and requires the `check`, `browser`, `runtime`, and `ios` jobs to have succeeded. A missing token, wrong build branch, missing or unsuccessful run, or GitHub API error blocks deployment. This also guards dashboard rebuilds that do not update the protected branch. Direct use of Wrangler or local deployment outside Workers Builds does not use this GitHub gate; the normal local deployment script still runs `npm run check`.

The entrypoint writes the supplied settings to a new, owner-only temporary file and verifies the exact-commit GitHub gate. Production preflight verifies the D1 schema and remote secret names. Under one build lock, the release builds packages once, builds the Linux/amd64 image with the browser policy enabled, and runs `runtime/verify-office.py` inside it. It pushes that qualified image to the Cloudflare registry and pins both containers in the generated deployment configuration to its immutable digest. The release audits the same assets, then Wrangler uploads them and uses the prebuilt image without rebuilding packages or the image. The temporary settings file is removed on completion or a caught failure. Record the deployed Worker version and container digests, wait for both rollouts, and perform read-only signed-in production checks. Worker health alone does not qualify either container.

Workers Builds frontend assets use the source commit timestamp instead of wall-clock build time, so repeat builds of the same source do not change their hashes solely because of the clock. `SOURCE_DATE_EPOCH`, when supplied, takes precedence. Interactive local builds retain their actual build time.

To qualify the build environment without deploying, temporarily set the deploy command to `node scripts/workers-build.mjs --qualification-only`. This builds and tests the image without running repository checks or deploying. Restore the ordinary deploy command only after the qualification build succeeds; GitHub checks and production preflight still run on the real release.

The dedicated build token is restricted to the DSH account and `khimba.ai` zone. It has Workers Scripts and Containers edit, D1 read, R2 edit, account and user discovery read, and zone read and Workers Routes edit. Check and update its permissions only when a concrete build error establishes that another permission is needed.

Before promoting a release, confirm that the full applicable GitHub Actions and release checks have succeeded for the **same commit**. Advance `release/production` to that reviewed commit using a fast-forward push; do not force-push or use a moving branch without checking its commit. Monitor the Workers Build and verify the deployed Worker and both container rollouts. A failed build can occur after the Worker has been uploaded, because Worker and container deployment are not transactional; inspect production before retrying. Cloudflare currently limits builds to 20 minutes and 20 GB of disk, so qualify the first complete remote build and its duration before relying on this path for releases. If it exceeds these limits or cannot run the image verification, leave the previous release process in place and resolve the limitation; do not skip the checks.
