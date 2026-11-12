# Historical validation and deployment receipts

These dated records describe earlier builds and deployment procedures. See [the operations guide](OPERATIONS.md) for the current fresh-install procedure.

The first table records local results. Production publication checks are recorded separately below; provider-account acceptance remains outstanding.

| Check | Result |
| --- | --- |
| TypeScript gateway and hosted plugin | Passed |
| Automated tests | 80 tests, including Khimba/Auth0 login, signed-token validation, invitation/replay/account-linking checks, removal of member access, both identity schema migrations, and the existing isolation/durability/connector suite |
| Wrangler Worker dry run | Passed; account assets bundled, D1/R2 and both Durable Object classes bound |
| Local Wrangler HTTP | Health endpoint returned 200; unauthenticated account state was explicit and protected workspace access returned 401 |
| Native Harness startup | Passed against a synthetic local gateway fixture |
| Native session creation and streamed mock model response | Accepted through `/api/session/create` and `/api/session/prompt`; completed turn persisted |
| Native restart and same-session continuation | Passed; two completed turns, 30 contiguous persisted events, two mock assistant replies |
| Hosted prompt durability and retries | Passed; input was present in durable history before its acknowledgement; retrying the same request ID did not add another turn |
| Local D1 migration | Applied successfully through Wrangler; 18 SQL commands |
| Linux/amd64 Docker image | Built successfully with Node 24.13.0 and pinned Harness packages |
| Office document qualification | DOCX, XLSX and PPTX reopened and each converted to a one-page PDF with extractable text |
| Spreadsheet recalculation | Formula `=A2*2` recalculated from 21 to 42 |
| PDF rendering | First PDF page rendered to PNG |
| Account UI source lint | 0 failures; three heading-label warnings (organisation/workspace context labels) |
| Browser visual/interaction review | Blocked: in-app browser reported local browser use disabled in Work settings |
| Cloudflare deployment | Published in setup-only mode; see production checks below |
| Real Khimba/Auth0 login, office OAuth and model integration | Not performed: provider application credentials absent |
| Cloudflare egress, idle lifecycle and hosted crash recovery | Pending authenticated staging acceptance |

The native runtime fixture contains only synthetic test content. No customer email, files, calendar data or real model requests were used. Re-run `npm run check` and container qualification after changes. The full staging release procedure is in `OPERATIONS.md`.

## Initial production publication

- Account URL: `https://dsh.khimba.ai`; Worker `dsh-office-production`.
- Worker version: `0123fa25-fdf5-4834-9824-5b66224e333c`, serving 100% of its deployment.
- Container application: `a038fc49-1332-4287-a4ea-6a7d0407b55e`; image digest `sha256:1b64454d1cecf3d2f5baf90487052713706b864be57bbb404619564a93bca90c`.
- Cloudflare accepted the container image and application; its most recent status was `provisioning` with zero live instances. No production Harness session has been started or qualified.
- Dedicated D1 database and private R2 bucket were created with EU jurisdiction. This does not assert EU-only processing for the full application.
- Production D1 migration applied; Worker assets and both Durable Object bindings deployed.
- Cloudflare custom-domain API confirms the domain is enabled and a certificate is assigned. Public DNS resolves through both Cloudflare and Google resolvers.
- HTTPS verification checked the certificate normally, while pinning the IP returned by public DNS to avoid a stale local negative DNS cache. The initial deploy script's immediate health fetch failed with `ENOTFOUND`; the upload itself completed successfully.
- `/health` returned 200 with `setupRequired: true`; `/api/me` returned signed-out, login-disabled state. Authentication, connections and private workspace/file endpoints returned 503 as intended.
- The served HTML, JavaScript and CSS match the local source bytes. Detailed HTTP checks and image/version receipts are in ignored `.data/production-publication.json` and `.data/deploy-production.log`.

This publication does not enable customer use. Configure Auth0, Google, Microsoft and DeepSeek credentials, provision `*.dsh-workspaces.khimba.ai` DNS and its matching wildcard certificate, complete staging acceptance, and redeploy with `setupOnly: false`. The current Wrangler credential cannot manage DNS records or SSL certificates; the account custom domain was provisioned automatically by Workers. Browser review is still blocked by Work settings.

## Direct-login deployment

The former identity service was removed and the app redeployed on 6 November 2026:

- Worker version at that deployment: `db6bd9d4-65dd-4d71-b48e-1f3999f0edd7`.
- Container image: `sha256:dede7ad5dc7f0cee290292912ca199b741a749c24e5fd9a5b5f89202a65186fa`; Cloudflare accepted the application update. This exact image passed Word/Excel/PowerPoint-to-PDF, formula recalculation and PDF rendering checks.
- All 79 tests, both TypeScript checks and the Worker build passed. The 22 direct-login tests use locally signed test ID tokens and mocked provider endpoints; they are not real provider-account acceptance evidence.
- Production migration `0002_direct_login.sql` applied successfully. Before migration there were zero users, organisations, sessions and workspaces. Afterwards, the live schema has immutable login identities and no former-provider columns/webhook table. A populated local migration fixture also verified preserved ownership and foreign-key consistency.
- Dependency lockfile, runtime source, local deployment settings, live Worker bindings and stored Worker secrets no longer contain the former identity service. The applied initial migration remains unchanged as deployment history.
- Public HTTPS assets match local source. `/health` and `/api/me` confirm setup-only mode, with both login providers disabled pending credentials. Private and login endpoints stay closed.
- UI source lint has no failures; browser review was attempted again and remains unavailable because local browser use is disabled in Work settings.

Receipts: `.data/direct-login-live.json`, `.data/direct-login-removal.json`, `.data/direct-login-office-verification.json`, `.data/direct-login-check.log`, and `.data/deploy-direct-login.log`. Provider setup and invitation bootstrap no longer require an enterprise identity account; see `OPERATIONS.md`.

## Shared Khimba Auth0 integration (historical setup-only deployment)

The user chose AI Ireland's existing Auth0 setup with a dedicated DSH application.

- Active Worker version **`345cfc2b-f9ea-48b7-8850-4dd66bfc5fb6`**, verified at 100% traffic on `https://dsh.khimba.ai`.
- Public discovery for `dev-54lp7iowe62el7yt.eu.auth0.com` returned 200 and confirmed the expected issuer, authorization/token/JWKS endpoints and S256 support. This verifies the tenant endpoint, not a DSH application registration or user login.
- All **80 tests** passed, including 22 Auth0 login cases and two populated migration fixtures. Both TypeScript checks, browser JavaScript syntax and Worker bundle checks passed. Login tests use synthetic signed tokens and mocked provider endpoints.
- Remote migration `0003_auth0_login.sql` applied; the live identity schema accepts Auth0 and the foreign-key check is clean. There were zero users, identities, organisations and sessions before deployment.
- Auth0 login requests identity scopes only, verifies the DSH client audience and verified email, and retains invitation/membership checks. Existing Khimba SSO is permitted without forced reauthentication. Office grants and source access remain independent.
- The deployed HTML, JavaScript and CSS match the local files. `/health` and `/api/me` return 200 with setup required; login, callback, connection and workspace endpoints return 503. No customer access has been enabled.
- The container digest is unchanged from the previously qualified image: `sha256:dede7ad5dc7f0cee290292912ca199b741a749c24e5fd9a5b5f89202a65186fa`. Cloudflare reported no container application change; document qualification was not needlessly repeated.
- **Still pending:** create the dedicated Auth0 application, enable the existing production identity connection for it, save its client ID/secret, then verify a real invited login. Exact registration settings are in `auth0-production.application.json`. No existing Auth0 application or account was modified.
- The user requested the Codex in-app browser. It was retried and returned `Local browser use is disabled in Work settings`. Dashboard registration and visual/interaction review cannot be claimed complete. Office-provider credentials, DeepSeek configuration, workspace wildcard DNS/TLS and full staging acceptance also remain outstanding.

Receipts: `.data/auth0-tenant-discovery.json`, `.data/auth0-pre-migration-counts.json`, `.data/auth0-live.json`, and `.data/deploy-auth0.log`.

## Deployment configuration recovery — 7 November 2026

- Reconstructed the ignored `deployment.production.json` from the live Worker's bindings and the Cloudflare D1/container records. It targets the existing production database, EU R2 bucket, account hostname and workspace domain; `setupOnly` remains enabled.
- Verified that the production Worker retains `TOKEN_ENCRYPTION_KEYS`. Its value was not retrieved or replaced. No provider secrets were present, and the Auth0/Google/Microsoft client IDs were empty.
- Enabled explicit `preserveRemoteSecrets` recovery mode locally. Production preflight passed without a local secrets file by verifying the deployed secret names against the target account and Worker.
- The production Worker dry run passed with `--containers-rollout=none`. Docker was not running, so this check did not rebuild or qualify the existing Container image.
- No live Worker deployment or Auth0 application registration was performed during configuration recovery. Auth0 Dashboard requires an authenticated browser session before registration can proceed.

Recovery receipts are in the ignored `.data/recovered-settings.json` and `.data/recovered-containers.json`. The recovery procedure is documented in `OPERATIONS.md`.

## Dedicated US Auth0 application — 7 November 2026

The user authorised moving DSH to the accessible tenant rather than sharing AI Ireland identity.

- Created **DSH Office Production**, a Regular Web Application in `dev-tdy02dxcrbljwlwa.us.auth0.com`, client ID `G4FfaUvwaydQNCXH7jVy9qKRlC2ESw7K`.
- Saved exact production callback, logout and web-origin URLs. Verified Authorization Code is the sole enabled grant, RS256, OIDC conformity and Client Secret (Post).
- Verified the database connection is enabled and Google social login disabled for this application. Other applications were not modified.
- Saved `AUTH0_CLIENT_SECRET` directly into encrypted Worker storage and cleared the temporary clipboard. No secret value was printed or committed. Existing `TOKEN_ENCRYPTION_KEYS` was preserved.
- Updated production configuration and published Worker version `a7da2465-1966-478d-88f1-4e2101929999`, including the Sign in to DSH wording. Used `--containers-rollout=none`; the previously qualified Container image was unchanged.
- Verified live Worker tenant/client bindings and both encrypted secret names. `/health` still returns `setupRequired: true`.
- Public tenant discovery confirms the new issuer and S256. An unauthenticated `prompt=none` authorisation request with the registered client/callback and PKCE returned `login_required` to the expected callback. This validates authorisation routing, not a real user login or secret exchange.
- All 84 tests, both TypeScript checks and Worker build passed. Real invited-user login, Google/Microsoft connectors, model integration, workspace wildcard DNS/TLS and hosted acceptance remain outstanding.

Receipts: `.data/dedicated-auth0-live.json` and `.data/auth0-dsh-configured.png`.

## Workspace wildcard provisioning — 7 November 2026

- Created a proxied wildcard A record for `*.dsh-workspaces.khimba.ai`, using `192.0.2.1` as the originless placeholder. Public DNS resolves a synthetic workspace hostname to Cloudflare proxy addresses.
- Added explicit `workspaceRoutingEnabled: true` to production while preserving `setupOnly: true`. The generated configuration attaches `dsh-workspaces.khimba.ai` as a Worker Custom Domain and `*.dsh-workspaces.khimba.ai/*` as a Worker route. Default setup-only deployments still expose only the account host.
- Published Worker version `a409229d-4dfe-4273-b8aa-78e96be6de43` without changing the Container image. The account health endpoint remains healthy and setup-only.
- Cloudflare automatically ordered managed certificate `38748184-49f1-4e6f-b5e8-39d9d2c4e261`, explicitly listing `*.dsh-workspaces.khimba.ai`, `dsh-workspaces.khimba.ai` and `khimba.ai`. No paid Advanced Certificate Manager subscription was activated.
- Cloudflare's validation TXT records are publicly visible; certificate issuance is automatic. Initial HTTPS attempts correctly failed while issuance was pending.
- Routing configuration and gateway setup-gate tests passed (18 focused tests), as did TypeScript and diff checks.

Provisioning receipts: `.data/workspace-routing.json` and `.data/workspace-dns.png`. Final TLS receipt: `.data/workspace-tls.json`.

**HTTPS qualification passed:** the synthetic host `w-00000000000000000000000000000000.dsh-workspaces.khimba.ai` completed TLS with normal certificate validation enabled. The Google Trust Services certificate explicitly includes `*.dsh-workspaces.khimba.ai` and expires on 5 February 2027. HTTPS returned `503` with `{"error":"Workspace setup is in progress"}`, confirming both wildcard routing and the closed setup gate. Workspace DNS/TLS is complete; provider configuration and signed-in acceptance remain outstanding.

## OpenRouter private-beta activation — 7 November 2026

- Enabled production sign-in (`SETUP_ONLY=false`) with the existing dedicated Auth0 application and verified wildcard routes. Google and Microsoft client IDs remain blank; those optional connectors are disabled.
- Stored the user-supplied replacement OpenRouter key as an encrypted Worker secret. Existing Auth0 and encryption secrets were retained. The temporary local key file was removed after verification.
- Selected `deepseek/deepseek-v4.1-flash-1017` through OpenRouter's Anthropic Messages endpoint. The unchanged Harness image still requests internal model `deepseek-flash`; the Worker substitutes the configured upstream model and adds the required thinking budget (4,096 of the runtime's 8,192 maximum tokens). Caller-supplied routing and fallback overrides are removed.
- Real provider verification returned HTTP 200, a complete streamed tool call, and a second complete response after submitting the synthetic tool result. The second request used the deployed request-normalisation helper and ended with `end_turn`, without token exhaustion. This was a direct provider check, not yet a hosted-container task.
- The first real Auth0 callback exposed a Workers runtime incompatibility: `redirect: 'error'` throws `TypeError` before the outgoing request. Reproduced this with the installed workerd runtime and replaced it with `manual` in Auth0, model, identity and download calls. Non-OK/redirect responses remain rejected; model redirects return a generic 502 and cancel their bodies. No credentials are forwarded to redirect destinations.
- Published corrected Worker version `a1a9e3ef-f925-43ab-9ee0-6f271819d0a6`. All **94 tests**, both TypeScript checks and Worker build passed, including token/model redirect rejection. The existing qualified Container image was retained with `--containers-rollout=none`.
- Live `/health` reports `setupRequired:false`; `/api/me` reports Auth0 configured. Unauthenticated private API and synthetic workspace requests return 401 over valid HTTPS. The browser displays **Sign in to DSH** and reaches the dedicated Auth0 login.
- Created the first organisation and private owner invitation for the user; no invitation email was sent. Auth0 signup succeeded, and the corrected callback reached identity verification. Auth0 initially marked the new email as unverified. The verification message was delivered to Gmail Spam; the user must complete that link before first enrolment. No verification requirement was bypassed.

Receipts: `.data/openrouter-verification.json`, `.data/openrouter-production-live.json`, `.data/workerd-redirect-repro.json`, `.data/launch-check.log`, `.data/deploy-redirect-fix.log` and `.data/dsh-live-signin.png`. Hosted login, launch and task results will be recorded below after email verification.

### Hosted acceptance follow-up

- The user verified the Auth0 email. A fresh private-invitation login completed the real token exchange, signed-token validation and atomic owner enrolment. The signed-in DSH dashboard shows the owner account, workspace launch control and disabled optional connectors. Production has one user and one immutable Auth0 identity.
- First hosted launch exposed a Containers SDK registration issue: a static class field shadowed the inherited `outboundHandlers` setter, so the SDK registry was empty. Registered the handler in a static block instead. A regression test now exercises registry selection rather than mere property presence.
- The corrected Container starts and its native Harness page loads over the user's wildcard HTTPS hostname. Browser boot then exposed a missing `configForms`/`settingsSchema` dependency in the restricted native profile; the local API smoke test had not exercised browser-plugin activation. This remains under repair; loading the Container alone is not successful hosted task acceptance.

Receipts: `.data/dsh-owner-dashboard.png`, `.data/owner-bootstrap-verified.json`, `.data/launch-container-state.json`, `.data/hosted-ui-startup-error.txt` and `.data/deploy-handler-fix.log`.

### Native runtime qualification and transport

- Added a host-owned read-only settings service exposing only `settings.describe()` with a non-writable, document-free snapshot. This satisfies the native client `configForms` and `settingsSchema` foundations without enabling settings, plugin, credential or model-editing RPCs. The stock mutation controllers and editing pages remain disabled.
- A real local browser now loads the complete native UI and submits a chat message with the synthetic streamed response. All 97 tests, type checks and Worker/package builds passed before the image build.
- Built and qualified Linux/amd64 image `sha256:b0ec4d119cefcee71fe930f03538c62da057ad2f85a29836056d38ec5852c8e7`: DOCX/XLSX/PPTX creation and reopen, conversion of all three to one-page PDFs, spreadsheet recalculation to 42, and PDF page rendering all passed. Pushed and deployed that exact tested image. Cloudflare rollout `525401e5-d96b-437d-b141-d1403caad244` completed, updating all five warm instances to application version 3.
- The hosted native interface revealed a separate platform transport issue: a WebSocket response cannot be returned through Durable Object RPC (`DataCloneError`). Routed browser proxy requests through the Durable Object `fetch` transport instead. Caller credentials and internal headers are stripped, and the gateway supplies the authenticated database session hash; the Durable Object removes that header and checks the live session before proxying. Regression checks include spoofed headers, missing/invalid sessions, and preserved upgrade headers. All 98 tests and typecheck passed.
- Published Worker version `798e502e-37c8-4c2d-8080-25cc2fbf6890`, retaining the qualified image. The hosted native UI now boots, accepts a real document task and reaches OpenRouter. The first real stream exposed nullable cache-usage fields which the stricter native DeepSeek adapter rejects; request success alone did not establish native response compatibility. That normalisation is being completed before task acceptance is recorded.

Receipts: `.data/native-ui-fixed-local.png`, `.data/runtime-image-qualification.json`, `.data/runtime-image-push.log`, `.data/runtime-rollout.json`, `.data/qualified-container-live.json`, `.data/deploy-live-runtime.log`, and `.data/deploy-websocket-fix.log`.

### Hosted private-beta document acceptance

- Final Worker version `645d272c-0857-4554-9743-daa9d6a69a3e` deployed cleanly. The final `npm run check` passed 101 tests across 13 files, both TypeScript checks and both package/Worker builds.
- The verified invited owner completed a real task in the hosted native UI using DeepSeek through OpenRouter. The task finished in 19 seconds across 13 reported steps and produced `dsh-launch-check.docx`.
- The OpenRouter stream normaliser removes nullable cache-token counts and an incompatible thinking-signature field before the stream reaches the pinned native DeepSeek adapter. A regression fixture replays the actual adapter path; this records the compatibility boundary rather than attributing earlier stale retries to a proven cause.
- The generated Word file appeared in the account page's saved-files list and downloaded successfully. Independent ZIP/XML inspection confirmed a valid Office document: 36,815 bytes, SHA-256 `0fc20ee5341a166429db2c087d60120ff0dc6dd1aeb831b04429c6e214373757`.
- After the workspace Container was stopped and destroyed, the account download returned the same file with the identical SHA-256. On restart, the native UI restored the completed conversation and its existing Word-file reference. A second hosted model turn completed in 34 seconds, reopened the existing DOCX without modifying it, and confirmed five paragraphs.
- That restarted runtime converted the restored DOCX with the bundled `libreoffice-kit` workflow. Conversion exited successfully using the WASM backend with no missing fonts. The PDF downloaded through the account page; independent local `pypdf` inspection confirmed one page, 27,307 bytes and the expected text, with SHA-256 `5fc52d272ab790bcbead8da060c10aef27635d1176c7039505ca3152b6cd28bd`. This qualifies hosted conversation/file restoration and document conversion after Container destruction for the tested owner workspace.
- The task ran on the previously qualified Linux/amd64 image `sha256:b0ec4d119cefcee71fe930f03538c62da057ad2f85a29836056d38ec5852c8e7`.
- Google Workspace and Microsoft 365 connectors remain disabled pending their separate OAuth applications. Cross-organisation, multi-user, cancellation, idle-lifecycle and destructive-data acceptance remain outstanding.

Final live health verification also passed. Receipts: `.data/live-document-verified.json`, `.data/final-live-check.log`, `.data/final-live-health.log`, `.data/openrouter-production-live.json` and `.data/dsh-live-final.png`.

## Web research and Automation compatibility deployment — 7 November 2026

- Added the native Automation UI and schedule tool to the hosted profile. One-off and recurring task records persist in the native durable schedule unit; Workspace Durable Object callbacks mirror the earliest active occurrence so a due task can start an idle Container.
- Added bounded OpenRouter server-side web research to model requests: at most three Exa searches, five OpenRouter fetches and eight combined server-tool calls per model request, with fetched content capped at 16,000 tokens. No search/fetch key is passed to the Container, whose direct network access remains disabled.
- Representative full-size direct OpenRouter calls passed for both the direct-chat and Anthropic Messages paths. The probe reported two executed tool calls and one web-search request; its fetch usage counter remained zero despite the requested and executed second tool, so that provider counter is not treated as proof of fetch execution.
- Hosted web research passed through the native UI. A fresh chat visibly requested both **Web search** and **Web page fetch**, then produced an official Cloudflare report with source links. An existing chat that predated the tool change was retried successfully and also used both tools, establishing compatibility for fresh and restored conversation state rather than only a marker response.
- Hosted one-off scheduling passed from a stopped workspace. The native UI saved **DSH scheduled wake check** for `2026-11-07T20:36:00Z`; the workspace was stopped before it was due and remained closed. Shortly after the due time, the Container woke without the workspace being opened, the schedule recorded its run and ended once, and `dsh-schedule-check.txt` appeared in saved files.
- Independent download verification confirmed the scheduled file contained exactly `SCHEDULE_WAKE_OK_20261107`. Its saved-file ID is `381e45eb-7889-4c0c-8364-1680c29f1941`. This qualifies one-off persistence, stopped-workspace wake-up, model/tool execution, file durability and completion for the tested owner workspace. Recurring production delivery was not tested.
- The stream adapter passed an exact native replay fixture. Final verification passed 111 tests across 14 files, both TypeScript checks and both package/Worker builds.
- Final Worker version `fc9f2602-b4cc-42d5-9eac-dafd1a077edb` is deployed with Linux/amd64 Container application version 5, image `sha256:d9761a33e8a0ee3dfe0fccf47b4770157c1e4a232506f134d879ff6db42a0195`. The rollout completed; the live Container receipt reports no active rollout.

The final production scheduling form was visually verified after restarting on the v5 image: Create and Discard sit above the separate account footer with no overlap. Screenshots: `.data/dsh-scheduling-form-live.png` and `.data/dsh-scheduling-live.png`.

Receipts: `.data/web-schedule-release-tests.log`, `.data/web-schedule-final-check.log`, `.data/openrouter-web-probe.json`, `.data/openrouter-web-messages-probe.txt`, `.data/dsh-web-live.png`, `.data/dsh-web-existing-session.txt`, `.data/dsh-schedule-record.txt`, `.data/dsh-schedule-wake-account.png` and `.data/web-schedule-container-live.json`.

## Email-based UI themes — 7 November 2026

- Deployed Worker `7c27d2ed-9c76-429e-9d5b-e912f819cf76` with migration `0004_user_theme.sql`. The existing container image is unchanged.
- Gmail/Googlemail addresses default to the Google-inspired light theme; recognised Microsoft consumer domains and `microsoft.com` default to Microsoft-inspired light styling. Unknown/custom domains retain DSH. Exact-domain matching avoids lookalike domains.
- The account Appearance selector persists a per-user override or resets to Automatic. Appearance does not grant connector access or change output formats. The gateway applies the effective preference to the authenticated native workspace HTML shell and serves its stylesheet within that workspace origin.
- Typechecks, build and 115 tests across 15 files passed. Tests cover defaults, lookalikes, override persistence/reset, user isolation, invalid input, unauthenticated requests, cross-origin mutations and authenticated workspace stylesheet routing.
- Hosted verification: Steven's Gmail account initially selected Automatic (Google); Microsoft override survived account reload and produced the Microsoft workspace palette. Restored Automatic and verified the Google workspace palette (`#1967d2` accent, white base). Production health/assets verification passed.
- Screenshots: `.data/theme-google-account.png`, `.data/theme-microsoft-account.png`, `.data/theme-google-workspace.png`, `.data/theme-microsoft-workspace.png`. Receipts: `.data/theme-tests.log`, `.data/theme-build.log`, `.data/theme-migration.log`, `.data/deploy-themes-final.log`, `.data/theme-health.log`.

## Office UX release — 7 November 2026

- Reworked the account app into Work, Files, Scheduled tasks, Connections and Settings. Work offers draft starters and direct Resume links, shows newest conversations first, and separates task activity from Container uptime. Settings contains appearance, team administration and provider-specific connector instructions. Downloads remain authenticated attachments; source/support files are separated from generated deliverables.
- Added migration `0005_workspace_launch_intent.sql` and authenticated one-use launch intents. Backend tests cover saved-session ownership, private drafts remaining out of URLs, single consumption under concurrent requests, input validation, cross-origin rejection and no-store context responses.
- Added a hosted browser client with DSH Office branding, office copy, unsent starters, consistent navigation, advanced details, accessible labels and live theme refresh. Fixed light-theme inline-code/code-block tokens. The browser client is bundled as a classic ModuleLoader artifact with the pinned native scheduler factory and its licence notice.
- Kept native scheduler controllers, validation, recurrence and persistence. The presentation adds direct manual creation, active Workspace or canonical-root defaults, advanced session behaviour, and a complete rule/result review. Receiver-sensitive integration tests cover native locale/slot registration; UI tests exposed and corrected an observer update loop and stale review content on the Records tab.
- Final local verification passed 128 tests across 17 files, both TypeScript checks, package/client and Worker builds, JavaScript syntax and whitespace checks. The final Container browser bundle SHA-256 is `1108e1085f26bf409ace4490ef3482348bc4c6b6a06072d424352094d8c32fc5`, independently checked inside the built Linux/amd64 image.
- Real local-browser verification passed: unsent starter draft, synthetic streamed task completion, saved-task reopening from account, workspace-to-Files navigation, appearance change in an already-open workspace, schedule create/pause/resume/edit/recurrence and Records views. Paused schedule state survived a runtime restart. Account and native composer layouts were checked at 390 pixels; the native heading wraps and starter actions remain visible. These synthetic checks do not establish real recurring production delivery or optional connector consent.

Local receipts: `.data/ux-final-check.log`, `.data/ux-release-typecheck.log`, `.data/ux-release-build.log`, `.data/build-ux-final-image.log` and `.data/ux-final-smoke.log`.

### Production acceptance

- Final Worker `7c114e5d-e49a-4003-974b-694fc6bd7c0f` is deployed. Container application version 6 completed rollout `24b1c70a-d774-44fd-b316-756ca376e707`, with no active rollout remaining, using Linux/amd64 image `sha256:1a353a8d150a2edcbd8cafb7df9a26dfd2ae1c442c6bb9dd712485b2fa49059e`.
- Public health, enabled Auth0 sign-in, authenticated-route rejection for unauthenticated callers, and all five account/theme asset hashes passed. Google and Microsoft connector OAuth applications remain unconfigured; the UI now gives owners concrete setup instructions and everyone a file/web alternative.
- The verified owner account shows the new Work/Files/Scheduled tasks/Connections/Settings navigation, newest-first Resume links, Idle without a Stop control when no task runs, separate supporting files and Appearance in Settings. An existing PDF downloaded with its unchanged SHA-256 `5fc52d272ab790bcbead8da060c10aef27635d1176c7039505ca3152b6cd28bd`.
- An existing active workspace retained its prior runtime after rollout. The Settings troubleshooting restart action flushed/stopped/reopened it on the new image. Saved conversations and files remained listed, and the native interface showed DSH Office branding, draft starters and the new navigation.
- Production scheduling opens directly into the manual form. With `qwe` listed first and My workspace current, the settled default is **My workspace**, with session behaviour under Advanced and a time/result review. No production schedule was created during this UX acceptance; the create/pause/resume/edit tests used the local synthetic runtime.
- Production Resume opened the specific saved “Use web search to find” conversation and its prior content. Inline code computed as text `rgb(32,33,36)` on background `rgb(241,243,244)`, fixing the original dark-on-dark regression. Detailed response usage is hidden until Advanced opens. Browser client error log was empty after the new runtime loaded.

Production receipts: `.data/deploy-ux.log`, `.data/deploy-ux-restart.log`, `.data/ux-rollout.log`, `.data/ux-container-live.json`, `.data/ux-production-live.json`, `.data/ux-health-final.log`, `.data/ux-work-live.png`, `.data/ux-workspace-live.png` and `.data/ux-schedule-live.txt`.

## Estate agents plugin — 7 November 2026

- Added the organisation-gated `@dsh-office/estate-agents` package, shared property/asset records, versioned agency brand specifications, property-scoped assistance, durable jobs, campaign revisions and approval-controlled downloads. D1 migrations `0006_estate_agents.sql` and `0007_estate_asset_provenance.sql` are applied in production.
- DeepSeek copy and Gemini visual analysis run through the server-side OpenRouter broker. Credentials stay in the gateway; isolated estate containers have no private workspace mount or general Internet access. Brand activation requires an owner/admin; campaigns record the approver, property revision and brand version.
- Final local verification passed 155 tests across 19 files, TypeScript checks and all package/Worker builds. Coverage includes organisation isolation, source ownership, revoked access during publication, stale edits, duplicate submissions, interrupted durable jobs, immutable source snapshots, approval records and disabling without data deletion. Campaign edits can explicitly select the current active brand while preserving prior versions. Authenticated social previews are available before approval; export downloads remain approval-gated.
- The exact Linux/amd64 runtime image passed five Python tests and ten HTTP qualification contracts: brand analysis, brand contrast validation, complete campaign rendering, editable-copy preservation after blocking layout overflow or contrast failure, strict AI-response validation, property extraction, scoped assistance, cancellation and provider failure. Actual PDF, DOCX and PNG files are generated; long descriptions paginate fully and long headings fit within bounded typography rules. Tests cover malformed material and AI responses, scanned-source handling, WOFF/WOFF2 fonts, both BER scales, letting rent periods and custom output dimensions. Social brand samples use the production social renderer, with labelled synthetic sales and lettings examples.
- Production qualification uses an isolated synthetic agency and an in-memory, time-limited test session. It preserves the test records, disables the feature and deletes only the temporary test session after each run. Real agency data, membership, authentication and private workspaces are not modified by this test.

Local receipts: `.data/estate-final-check.log`, `.data/estate-final-runtime-check.log` and `.data/estate-final-image-build.log`. Agency workflow and operational limits are documented in [ESTATE-AGENTS.md](ESTATE-AGENTS.md).
# Session review improvements — 8 November 2026

- `npm run check`: 178 tests across 22 files, TypeScript checks and Worker/client build passed.
- The real Harness fault fixture verifies automatic recovery from `STREAM_CLOSED`, exactly one execution of each completed file action, delivery of the latest steering message, prevention of stale retry tools and no recovery after explicit cancellation. The current local receipt is `.data/session-recovery-receipt.json`.
- Brochure requests are routed exclusively to the Estate Agents plugin and its approved brand/campaign pipeline. Generic Office brochure generation is not an alternative path. Estate runtime rendering tests cover actual documents; no claim is made about identical pagination in every Word installation.
- Local Chrome smoke verified hosted-client activation with no console errors. The final brochure starter routes directly to Properties. Native authenticated deliverable routes remain mounted separately from the customised browser wrapper.
- Gateway diagnostics tests verify effective model/tool metadata, redaction, completed versus incomplete streams and response correlation. Diagnostics are in Worker logs and safe runtime response headers, not injected into the session ZIP format.
- Final Linux/amd64 release-image qualification passed six renderer tests and ten HTTP contracts. The Word font regression verifies the selected family and requested weight, with a separate LibreOffice conversion/render check reporting no missing fonts. Image and source hashes are recorded in `.data/session-estate-image-hashes-final.txt`.
- Production Worker `0a750f9a-2150-4dd9-87a3-6724de1c4593` deployed successfully; Workspace v9 and Estate renderer v5 completed their image rollouts. Health returned 200. Live Chrome verification confirmed `Make me a brocheur.` loaded `estate-brochure` and called `estate_brochure_context`, returned the disabled-agency setup link without generating a standalone file, then answered a newer exact-response request with only `CONTINUATION_OK`. The Create a brochure starter navigated to `/#properties`. A fresh verification tab resolved a transient browser launch/connection stall; no client code was changed during that investigation. Release receipt: `.data/session-estate-release-receipt.json`.

## Private CRM property-work staging qualification — 12 November 2026

This qualification used the private, route-free synthetic staging pair. The
final active versions were:

- DSH gateway and workspace containers:
  `f50ad4d2-e561-4a61-916a-04df276f46ee` at 100%.
- CRM Worker and processor container:
  `a930ed8c-d031-4798-aa40-24b70325a899` at 100%.
- Deterministic qualification model fixture:
  `cc876ec1-d876-4cbc-8fd9-f19842fa7cb6` at 100%. Its checked-in staging
  configuration has no routes, public preview URL, bindings, variables or
  secrets; the deployment reported no targets.

The final frozen DSH check passed 750 tests across 67 files, TypeScript and
lint/ownership/table guards, package and Worker builds, the Worker/container
dry run and the distribution check. After the final qualification-runner digest
correction, the CRM check passed 341 tests across 40 files, four extractor
tests, TypeScript, tool build and the Worker/processor-container dry run. The
frozen property-work runner's focused suite passed 6/6, and the model fixture
dry run reported no bindings.

Hosted evidence was kept distinct by transport and release:

- **Office/account:** 63 authenticated staging requests passed seven account
  and CRM boundary checks: workspace isolation, shared-record isolation,
  restricted evidence, explicit shared-note confirmation, compliance/evidence
  prerequisites, website-intake retry isolation and shared-record preservation
  after workspace deletion. That account-mode runner explicitly did not
  exercise native tools. It is an earlier synthetic staging receipt, not a
  browser-visual acceptance of the final versions.
- **Native tool transport:** the earlier deterministic native acceptance found
  the fixture contact in its own agency and returned an isolated empty result
  in the other agency through `crm_party_search`. The final property-work run
  separately exercised `crm_property_work_get` through the real native
  transport, refreshed property revision 1 to 2, and passed launch, immutable
  binding, cross-agency, mismatched-instruction, running-state, rebind and
  forward-only manual-link controls.
- **Brochure:** the hardened hosted brochure run passed 17/17 checks across 50
  requests, including current CRM attestations, an immutable stale queued
  snapshot with no artefacts, a successful fresh render, exact preview and PDF
  withholding, digest-bound approval, final PDF/window-card/listing validation,
  PSRA content and match ranking. Receipt SHA-256:
  `7b4e6d626374cc1177f4d95c1b67be64d0b5c364c4bfad7c26f521251665134d`.
  It ran against the same final CRM Worker but precursor DSH and fixture
  versions before the later native-session-only and qualification-fixture-only
  changes; it was not represented as a rerun of those unrelated changes.
- **Private result preview and share:** the final property-work run passed 6/6
  checks across 54 requests. It verified the exact 70-byte text result and hex
  source digest, denied another agency's inventory and preview, rejected an
  unconfirmed share, then accepted the explicit exact-preview plus
  unverified-origin confirmations and stored the instruction-owned CRM
  document with the corresponding base64url document digest. The resulting
  provenance and CRM verification status remained `unverified`. Receipt
  SHA-256:
  `7fe684fc629379c478e11af2f7100470bb20713370724aef6065dabaf9dada2c`.

The share qualification initially compared the CRM document's canonical
base64url SHA-256 to the source inventory's hex SHA-256 and failed its final
runner assertion. The product had already verified and returned the correct
two encodings. The runner now tests each representation explicitly; this was a
qualification assertion correction, not a product or stored-document repair.

The 11 staging-only tables approved in [TABLE-APPROVALS.md](TABLE-APPROVALS.md)
were reconciled without helper tables. The historical import preserved 2,716 existing rows
across 33 retained tables. Final checks found zero foreign-key violations, zero
CRM migration-ledger rows and no retired `estate_properties` table, with all 11
approved names present. The operational migration tooling has since been removed
in favour of the canonical fresh-install schema.

Evidence limits are deliberate: the model was deterministic and synthetic;
the final hosted native/account visual split was not browser-verified; the
shared result was explicitly treated as unverified-origin material; no real
model provider, Google/Microsoft account or accountant workflow was qualified;
and no production Worker, database, route or feature activation was changed.

### Later native property-work staging run

A subsequent synthetic hosted run used DSH Worker
`00561830-e272-4004-a2de-f7ba1c84ceec`, CRM Worker
`a930ed8c-d031-4798-aa40-24b70325a899` and deterministic model fixture
`edcf9f2e-ba11-4e95-bca9-720fe997a85d`. It passed 8/8 checks across
86 requests, with no transient reads. It covered cross-agency and instruction
isolation, fresh immutable session binding, native access to current CRM
context, forward-only manual linking, scoped chat inventory, and preservation
of references and original event bytes across a workspace restart.

The run also verified exact presentation, preview and sharing of a result,
including that overwriting the workspace path does not change the shared bytes.
Manual private files required both preview and unverified-origin confirmations.
The credential-free receipt SHA-256 is
`b084d5da27df55e9856fca8b60535f835028bec5005732d3f4ebfc007e7a4c8f`.
This run does not establish that a person viewed the result or authored it,
and does not qualify a real provider, accountant workflow or production release.

### Final navigation and browser staging qualification

The final candidate passed the full DSH check (781 tests in 70 files) and CRM
check (344 tests in 41 files). The route-free staging deployment used DSH
Worker `f4a52bc9-5bd9-4430-a7f8-a989557f40f1` at 100%, workspace and estate
container version 14, and the same CRM Worker and model fixture as the later
native run above. Both container rollouts completed with all instances healthy.
The hosted property-work runner passed 8/8 checks across 86 requests, with no
transient reads (run `68ab4ebe-77c2-4214-96f2-964240688515`).

Authenticated browser qualification confirmed that property cards, detail,
tabs and instruction selection retain the native shell. Fresh property-wide
and instruction-scoped chats each started, appeared in the appropriate private
chat list and resumed. Desktop at 1440 × 1000 and mobile at 390 × 844 had no
horizontal overflow; the mobile dialog fit the viewport. The local staging
test proxy initially lacked WebSocket upgrade forwarding; after repairing that
temporary harness, the authenticated connection stayed open during the chat
checks. No product or staging configuration change was made for the harness.
This is synthetic staging evidence, not live provider or production approval.

### Production code deployment — 12 November 2026

After the user requested production deployment without Google/Microsoft
qualification and explicitly approved the three named CRM tables, the code pair
was deployed. Table approval is recorded in both repositories. The DSH production
D1 schema already matched the candidate, so no DSH D1 migration was needed.

- DSH Worker: `afc5f8d1-5361-49a5-bddd-49c6cbbfe67a`, 100%.
- CRM Worker: `5a49f4b5-b00c-4cde-9bfc-ff0dcff70cc6`, 100%.
- CRM processor: qualified staging image `535e5144c7d71df4968ab1f6389cbd903e2605c7c058681325abe43c4172d461`, 5/5 healthy.
- DSH workspace and renderer: the exact qualified staging images were promoted
  by immutable registry digest, avoiding a stalled local Docker registry pull.
  Workspace application version 35 (5/5 healthy) and renderer version 24
  (3/3 healthy) committed successfully, with no active rollout or reported errors.
- DSH checks passed 781 tests, lint, typecheck, ownership/table guards, build and
  distribution checks. CRM passed 344 tests, four extractor checks and the
  production-binding build/dry run.
- Production health returned 200; unauthenticated CRM returned 401. Five served
  JavaScript/CSS assets matched the release source SHA-256 hashes. Signed-out
  account smoke checks passed.

The production agency remains `catalogue_demo`; there are zero full approvals.
Property-work operations remain gated by full release scope. This deployment
does not claim full activation or Google/Microsoft/accountant qualification.
Authenticated production UI verification is pending a user sign-in. Private
deployment and image evidence is under `.data/property-work-production-release/`.

### Follow-up signed-in production checks — 12 November 2026

After user sign-in in the Codex browser, a fresh page load verified Today at
both `/` and `/account`: Agency work populated successfully. Opening
1 Coach House Yard from the property catalogue rendered its complete detail
view, and the observed `property.catalogue.get` and `relationship.listFor`
requests both returned HTTP 200. The earlier loading and invalid-input messages
were not reproducible after refreshing; stale client state is a possible cause,
not a proven root cause. No corrective code change or deployment was made for
this follow-up. Five focused Today/workflow tests passed. The latest production
deployment, sorted by creation time, was Worker
`41f7744c-c515-4604-8105-3e43ef367459` at 100%; this is later than the release
recorded above. These checks cover the reported Today and property-detail issues,
not full-CRM activation.
