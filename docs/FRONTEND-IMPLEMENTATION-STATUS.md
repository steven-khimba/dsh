# Frontend rewrite implementation status

The rewritten account frontend is deployed in production. On 12 November 2026,
the live account page served its generated `/office-assets/` bundle; a later
production release recorded rewrite commit `c893621` as its base. The evidence
below also covers subsequent local changes, which were not all included in that
release. Signed-in staging acceptance and rollback rehearsal remain outstanding.

## Current implementation

The owned TypeScript/React frontend covers Today/Work, Properties, People,
marketing, Settings and Email inside the Harness workspace. Harness is the
single signed-in application shell and navigation surface; the account origin
retains authentication, invitation/recovery and workspace launch. Existing
canonical account links enter the corresponding workspace destination rather
than presenting a second sidebar or mobile navigation bar. Native Harness chat
and the single native schedule controller remain. Plain CSS and existing
esbuild are used; account and workspace bundles share no duplicate React runtime.

Retired account renderers, Email/schedule presentation patches, the generic
Staff review/admin panel, the CRM UI installer and its tombstone wrapper are
removed. Active screens use canonical account links and current native panel
IDs. Old links and saved-layout panel identities are retained only as narrow
canonical redirects; they do not restore duplicate presentation. Provider
skins, identity transfers, path-only result checkpoints and legacy draft/job
replay fallbacks are removed.
Account file upload/deletion endpoints belonging to the retired Files-only UI
are removed; generated-file downloads and native chat attachments remain.

`db/schema.sql` is the sole installation schema. Historical SQL operations,
cutover tools/runbooks and additive Durable Object schema upgrades are removed.
Fresh stores initialise the current schema; incompatible existing stores fail
closed with reset guidance. Browser IndexedDB creation handlers, current initial
result loads and the current campaign brochure layout remain live functionality.
Ownership/table guards still reject retired masters and helper tables.

CRM remains the sole owner of property and People records. No new tables were
introduced by this cleanup.

## Production data discarded under user authorisation

On 12 November 2026 the user instructed: "erase whatever is incompatible and
then you can remove any migration or backwards compatibility code".

The production database initially matched the existing canonical schema and had
no retired `estate_properties` master. Targeted cleanup then:

- Deleted two completed legacy brand-edit snapshots without current fingerprints,
  after checking they had no brand-version, generated-asset, retry or message
  references. Verification found zero remaining old snapshots.
- Audited the sole active private workspace: all 22 ready artifacts lacked the
  exact timestamps required by the current presentation contract.
- Reset that workspace through its existing deployed `deleteWorkspace` method,
  discarding 10 conversations and 22 artifacts, then revoked its browser sessions
  and tickets and deleted its associated chat draft.
- Verified zero active workspaces and zero foreign-key violations afterwards.
  One compatible property-assistant draft and shared CRM/marketing data remain.

The protected temporary operations Worker was stopped and its local source,
configuration and token deleted. Evidence is retained in ignored local files:
`.data/production-workspace-compatibility-audit.json`,
`.data/production-incompatible-workspace-reset.json`, and
`.data/production-workspace-after-cleanup.json`. D1 cleanup/verification outputs
are in `/tmp/dsh-production-legacy-job-cleanup.json` and
`/tmp/dsh-production-cleanup-verification.json`.

## Validation

The complete repository check passed 806 tests in 91 files, ownership/table
checks, strict lint, all TypeScript projects, Worker dry-run and distribution
checks. Chromium/WebKit account checks passed 70 tests; real local CRM browser
qualification passed three journeys. Local CRM uses synthetic authentication,
disposable agencies and blocked outbound traffic, so it does not prove deployed
provider authentication.

The assembled native-workspace proof passed Email, attachments, schedules, native
chat and session reorder. Its verifier, policy and bundle hashes match the built
sources. Email delivery uses the read-only demo transport: the send attempt was
rejected and is not evidence of external delivery. Scoped Astra reviews found no
remaining substantive issue; the last account-endpoint removal has focused
regression coverage. The complete check passed again after those removals.

The earlier orphan schedule probe included a manual restart-delivery check that
was not replaced by the remaining automated coverage. Do not claim otherwise.

## Subsequent cleanup release work

At this cleanup checkpoint, the deployed Worker still read
`user_preferences.theme` and the empty `google_login_transfers` table. The
subsequent cleanup source no longer uses either. Their physical D1 removal must
occur with the matching Worker release, under maintenance, so the previous Worker
cannot serve incompatible requests. The cleanup's schema validator rejects the old
preferences table definition. No recurring migration or compatibility code is
retained for this cutover.

Do not resume the old workspace runtime between cleanup and cutover: it can
create old-format state again. Re-audit under maintenance immediately before
release. Old browser-origin storage cannot be remotely erased by a server reset;
incompatible stores require the site's stored data to be cleared on that browser.

The exposed Google secondary secret ending Qyg1 still needs revocation while
preserving the original production secret ending Lg2k. Google has blocked the
available disable/delete controls; no Google secret was uploaded to staging.
Both staging callbacks are registered and the staging model key is configured.
Host disk space and Docker recovered, and an earlier image passed offline policy
checks. That image predates the clean-install changes: rebuild a matching release
image. Deployment of those cleanup changes, signed-in staging acceptance and
rollback remain outstanding.

Refresh the existing staging rollback inventory at actual deployment time;
`.data/staging-rollback-baseline.json` is an earlier unexercised baseline.
