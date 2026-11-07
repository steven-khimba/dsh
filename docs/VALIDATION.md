# Validation — 6 November 2026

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

## Shared Khimba Auth0 integration (current deployment)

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
