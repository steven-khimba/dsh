# Frontend rewrite implementation status

This is a local implementation checkpoint, not a staging release receipt.
The gateway now serves the generated account frontend from `dist/frontend`;
no deployment to the requested staging hostname has been made.

## Implemented locally

- The account, agency, People, Properties, marketing, Settings, Email and
  schedule presentations are implemented in the owned TypeScript frontend.
  Native Harness chat and the shared native schedule controller are retained.
- The former gateway account renderers, native Email presentation patch and
  schedule DOM overlay have been removed. The CRM integration's former UI
  installer fails closed and no longer installs the retired renderers.
- The build separates published account assets from the internal workspace
  factory and metadata, and checks for retired sources, missing assets and a
  second React runtime. Strict TypeScript, lint and boundary checks apply.
- Local Chromium and WebKit tests cover account identity and navigation,
  property isolation, private drafts and the named frame bridge. A real local
  Harness browser fixture has exercised Email, schedules and native chat.
- A browser-operation policy has been implemented and tested against the local
  runtime, including unary and multiplexed calls, events and hidden Email
  actions. Staging images explicitly enable it, and the final assembled
  workspace proof passes against the reviewed operation inventory. A local
  proof is not signed-in staging acceptance.

The CRM remains the canonical owner of property and People data. The rewrite
adds no database tables; the existing private draft and voice stores retain their
names and ownership.

## Verification and remaining work

The latest complete repository check passed, including 89 files and 798 unit
tests, lint, TypeScript, the Worker dry-run and build audit. All 72 account
browser tests passed in Chromium and WebKit, including the combined Settings,
creation gates, guided directory, identity and route regressions. The expanded
policy-enabled workspace proof passed native session reorder across reload,
schedule CRUD/run/history, feedback, chat attachments/export, and retained Email
workflows. Signed-in staging acceptance remains pending.

The requested staging host is `reagent.staging.khimba.ai`. An ignored local
configuration identifies the existing staging D1 database, EU R2 bucket and
CRM service. Both staging OAuth callbacks are registered on the existing
Google clients, and the model key is configured on the staging Worker. The
user approved secondary Google secrets; configuration is still in progress.
Deployment, signed-in acceptance, security proof and rollback rehearsal remain
required. Production deployment is outside this release.
See [FRONTEND-PARITY.md](FRONTEND-PARITY.md) for the acceptance contract.

## Credential activation hold

During creation of a secondary Google sign-in secret, Google's accessibility
label exposed its value in an automation transcript. Treat that secondary as
compromised and do not use it. No Google secret was uploaded to staging. The
existing production secret remains active. Google's console currently blocks
both disable and delete of the secondary with contradictory enabled-state
messages, including after saving and reloading the client. Revocation is still
required before creating its replacement or activating staging sign-in.

The requested callbacks are registered and the staging model key is configured.
This credential hold does not qualify the rewrite as complete or replace the
remaining staging acceptance and rollback gates.

### Current staging rollback baseline

Before any frontend deployment, read-only Cloudflare inventory was saved locally
in `.data/staging-pre-rewrite-versions.json` and
`.data/staging-pre-rewrite-deployments.json`. The selected current deployment is
recorded in `.data/staging-rollback-baseline.json`. Refresh that inventory at
actual deployment time; adding a Worker secret also creates a new version, so
an earlier version-list entry alone is insufficient rollback evidence. The
baseline has not yet been exercised as a rollback.

## Parity audit follow-up

A read-only audit identified two concrete gaps requiring implementation before
acceptance: the guided-estate (non-CRM-home) Properties directory, and the
original capability gate/directory action for property creation. Those fixes
are implemented and have focused role-matrix and Chromium/WebKit coverage.
The directory additionally covers empty cursor continuation pages and real
epoch-second timestamps. The follow-up Astra review found no substantive
defect in that directory/capability scope and independently passed its
Chromium/WebKit and capability/adapter checks. The audit also confirmed that the older production screen
audit is not visual or signed-in acceptance evidence for this replacement.

Outstanding acceptance must still cover all recorded profile/role gates,
provider and destructive Settings flows, CRM and People mutations/conflicts,
guided marketing/voice/brand workflows, and narrow-screen operation of every
surface. Fixture results should be reported individually; they must not be
used to mark the entire parity table accepted.

### Latest campaign review checkpoint

The scoped follow-up Astra review found no remaining substantive defect in
campaign reconciliation and asynchronous load/adoption handling. The reviewer
independently passed all 24 marketing client/model/browser tests, including
new-ID and same-ID remote changes, explicit rebase choices, and a deferred
pre-save read that must not overwrite an adopted campaign or stop job polling.
This closes that local review slice, not signed-in staging acceptance.

### Staging policy image configuration

The staging deployment configuration now sets the Docker build argument
`DSH_ENABLE_BROWSER_PRODUCT_POLICY=1` through Wrangler's `image_vars`. Docker
passes it explicitly into `runtime/prepare.mjs`; host environment variables alone
would not configure that image build. A deployment configuration regression test
proves both staging container images enable the policy and production image
defaults remain unchanged pending promotion. This is not deployment evidence.

### Responsive Settings evidence

The owner Settings fixture now passes 320/390 px geometry checks in Chromium
and WebKit. The checks caught and fixed exact-callback wrapping and WebKit's
23 px native select rendering; Settings selects now measure at least 44 px.
The parent visually inspected the 320 px provider dialog and the updated
390 px owner page. A stable local capture is saved at
`output/frontend-acceptance/settings/settings-owner-390-webkit.png`.
This is fixture-based visual evidence, not real-provider staging acceptance.

### Local staging-image preflight

After disk-space and Docker recovery, the final-source Linux/amd64 image was
exported as `dsh-frontend-staging-qa:20261112-qualified` with staging policy
build argument enabled. Image manifest:
`sha256:804bfe904898aaa9eff92869f8b5fd869696d6a6b9a9376526ade3ceb7d68afc`.
Manifest list/image ID:
`sha256:1c0b57d85c559c930c7e802bbc8e0b9ef1ea7aa209eb525b802eedc68928ab0f`.

The offline (`--network none`) check passed both dispatch policy markers and
the patcher's idempotent integrity checks. A separate offline provenance check
confirmed the image's workspace bundle matches the successful assembled-workspace
receipt exactly. `.data/frontend-image-receipt.json` records this evidence.
The earlier disk-related image-check hold is resolved.

The build client hung after export completed and was terminated deliberately
(exit 130); this is not a successful CLI exit claim. The exported image remained
available and both container checks exited zero. This is local image evidence,
not deployment, signed-in acceptance or rollback rehearsal. Google credential
activation remains on hold.

Guided Properties also passes 320/390 px geometry checks on both engines. The
parent inspected `output/playwright/guided-properties-webkit-320.png`; corrected
selects, cards and pagination fit within the viewport. Full-page capture contains
the fixed-navigation stitching artefact, not a runtime overflow claim.

### Latest assembled workspace receipt

`.data/frontend-workspace-receipt.json` records the successful local
policy-enabled run with verifier, policy and built-client SHA-256 hashes. It
proves browser-local session reorder survives reload. Email copy, future
scheduling, cancellation and immediate send attempt used the actual installed
backend: its intentionally read-only demo transport returned 405 and the draft
became `uncertain`. The receipt records `sendAttempted:true`,
`sendSucceeded:false`, `demoReadOnly:true`; it does not claim external delivery.
No policy denials, page errors or unexpected failed responses were observed.
The temporary runtime patches were restored and checked. The attachment proof
also passed actual file-input upload, exact binary bytes, preview download,
removal and persistence of the empty attachment list.

### Property and organisation contract follow-up

The Properties adapter now consumes the owning CRM's projected instruction
prices and `updatedAt` work DTO, hydrates selected instruction details through
the existing read operation, and validates ownership and revision before merging.
Form submit handlers capture DOM elements before awaiting mutations. Letting
frequencies, offer channel limits and allowed-next status controls match CRM.
The combined browser suite passed 70 checks after these corrections and the
immutable organisation-transport fix. Deadline inputs now display local time,
preserve unchanged instants (including seconds and the repeated autumn hour),
and reject nonexistent spring-transition times before mutation. A scoped Astra
review found no substantive defect in that correction.

The opt-in `npm run test:frontend:crm` qualification passed three browser journeys
against disposable real CRM workers and the actual DSH gateway, with outbound
network blocked. It covers instruction price projections, work transitions,
offer creation/amendment, letting start and cross-agency denial. CRM scheduling
and scheduled cancellation require confirmed calendar proposals; the viewing
status control now offers only valid direct transitions.

The final scoped Astra source review found no substantive defect in this
qualification or the viewing boundary. Its limits remain explicit: synthetic
authentication/memberships, a forced full-release decision, mocked provider and
workspace infrastructure, Chromium only, and cross-agency read checks rather
than a complete write-authorisation matrix. It does not qualify deployed login
or an external calendar provider.

### Legacy Staff review scope decision

A late baseline trace found a generic Staff review/admin panel reachable through
the old explicit Work URL for non-agency full-CRM accounts. It was omitted from
the agreed parity inventory. On 12 November 2026 the user explicitly chose
"Retire the legacy panel; keep the agreed agency UI". The panel is intentionally
retired; its omission is not an outstanding parity gap. The normal agency
Properties workflow remains in scope.


### Dead-code and configuration cleanup

The follow-up reachability audit removed unused feature-barrel re-exports,
`parseManualPropertyLinkRequest`, `LoadingState`, `RelationshipTargetKind`, and
the uncalled gateway `crmPropertyImport` convenience wrapper with its sole
self-test. CRM's owning import operation is unaffected. The unconsumed
`DAILY_MODEL_REQUEST_LIMIT` setting/type/fixture was removed; actual model limits
continue to come from `organisations.daily_model_requests`.

Five ignored generated release/production Wrangler configurations still pointing
at the retired public directory were removed. The current staging configuration
was regenerated from source. Explicit plugin-denial configuration, saved-layout
compatibility and shared/public contract types retain real consumers and remain.

The orphan `scripts/verify-scheduling.mjs` was removed. Current automated schedule
checks remain, but that script also contained an unreferenced manual
restart-delivery probe; its deletion is not evidence that restart-delivery
coverage has been replaced. The scoped Astra cleanup review found no missed
runtime consumer or regression. The complete repository check passed 798 tests,
lint, types, build and distribution checks. The final workspace bundle hash is
unchanged and still matches the successful assembled-workspace receipt.
