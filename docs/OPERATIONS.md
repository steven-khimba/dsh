# Deployment and operation

## Required configuration

Use a separate staging environment before enabling a customer beta. Copy `deployment.example.json` to `deployment.staging.json` and supply the Cloudflare account ID, zone, account origin, workspace domain, D1 database ID and public provider client IDs. The account host and wildcard workspace host must be different. The settings files are ignored by Git.

To publish the account page before provider setup, set `setupOnly: true` in the deployment settings. This deploys the actual Worker and container, with only the account custom-domain route. The gateway blocks every authentication, connection, workspace and private-data route, including requests carrying an existing session. `/health` reports `setupRequired: true`. Only a valid encryption key is required in this mode; blank provider secrets are omitted from the upload. This is a closed setup deployment, not a usable customer beta.

Before activation, configure all provider client IDs/secrets and the exact callback URLs, provision wildcard workspace DNS/TLS, then set `setupOnly: false` and redeploy. Full mode requires all five secrets and enables the workspace wildcard route. Do not disable the setup gate until these prerequisites and staging acceptance are complete.

Example layout: `office.example.com` for accounts and `w-<workspace-id>.workspaces.example.com` for each private workspace. The Worker has no `workers.dev` route. Provision a proxied wildcard DNS record for the workspace domain and a certificate that covers that exact wildcard. A nested wildcard is not necessarily covered by the zone's default certificate. Verify HTTPS on an actual `w-...` hostname before release.

Do not configure R2 public access, a public bucket domain or a blanket container egress rule. The Worker supplies file downloads after checking membership; only the named `office.internal` outbound handler is permitted from the Container. No API keys, OAuth secrets or refresh tokens are passed to the runtime.

## D1 and R2

Using the intended Cloudflare account, create a dedicated D1 database and private R2 bucket:

```sh
node scripts/run.mjs wrangler d1 create dsh-office-staging
node scripts/run.mjs wrangler r2 bucket create dsh-office-staging
```

Copy the returned database ID into the settings file. Choose the required storage location/jurisdiction when provisioning; this repository does not promise EU-only processing. D1/R2 location, Containers placement, identity services and the model provider must be evaluated together if residency is a requirement.

If the R2 bucket was created with `--jurisdiction eu`, set `bucketJurisdiction: "eu"` so the Worker binds to that jurisdiction. Use `default` for an unscoped bucket.

`scripts/deploy.mjs` generates `.wrangler.staging.json`, applies the D1 migrations remotely and deploys the Worker plus its Linux/amd64 image. The image build context is the repository root; `.dockerignore` excludes secrets, local data, tests and deployment settings.

## Secrets

```sh
node scripts/keygen.mjs staging
```

This creates a mode-0600 `.secrets.staging.json` with a new encryption key and empty provider fields. Fill these locally, never in chat or tracked files:

| Secret | Purpose |
| --- | --- |
| `TOKEN_ENCRYPTION_KEYS` | JSON key ring: newest key first; each value is 32 random bytes encoded as base64url |
| `AUTH0_CLIENT_SECRET` | Dedicated DSH Regular Web Application in the shared Khimba Auth0 tenant |
| `GOOGLE_CLIENT_SECRET` | Google delegated connector code/refresh exchange |
| `MICROSOFT_CLIENT_SECRET` | Microsoft delegated connector code/refresh exchange |
| `DEEPSEEK_API_KEY` | Worker-owned model proxy |

The deploy command uses Wrangler's JSON `--secrets-file`; it does not interpolate secret values into shell commands. Old encryption keys must remain in the ring until every live grant and short-lived OAuth state has been re-encrypted or expired. A missing old key makes its grants unreadable and requires reconnection. Keep the key ring backed up in your secret manager.

## Khimba sign-in through Auth0

DSH uses the same Auth0 tenant as AI Ireland: `dev-54lp7iowe62el7yt.eu.auth0.com`. It has a **dedicated Regular Web Application**, its own client ID/secret and callback. Do not reuse AI Ireland's client secret or its tenant-wide Management API permissions. DSH requests only `openid email profile`; it neither requests Management API access nor stores Auth0 access/refresh/ID tokens.

The exact application settings are in [`auth0-production.application.json`](auth0-production.application.json). In the existing tenant:

1. Create **DSH Office Production**, type **Regular Web Application**. Register the exact callback `https://dsh.khimba.ai/auth/callback`, allowed logout URL `https://dsh.khimba.ai/`, and web origin `https://dsh.khimba.ai`.
2. Use Authorization Code only, RS256 ID tokens, OIDC conformity and `client_secret_post`. The Worker also uses PKCE, one-use browser-bound state and nonce checks. No API audience, offline access or client-credentials grant is needed.
3. Enable the same production identity connection used by AI Ireland, **AI-Ireland-Production**, for the new DSH application. Confirm the current connection in the dashboard first. This shares existing Khimba sign-in accounts and the Auth0 browser session. Keep development/staging connections disabled for DSH. Preserve every existing application's connection settings. Do not create another identity database or import users. This deliberately shares identity infrastructure; it does not share DSH workspace access.
4. Put the new public ID in `deployment.production.json` as `auth0ClientId`, with the tenant hostname in `auth0Domain`. Store the new client secret as `AUTH0_CLIENT_SECRET` in the mode-0600 `.secrets.production.json`. Never paste a secret in chat or commit it. Keep `setupOnly: true` until all release prerequisites are satisfied.
5. Confirm the callback and enabled connection after saving, deploy, and exercise a real invited login using an existing Khimba account. If signing in through another enabled social connection creates a different Auth0 subject, it is a different DSH identity. DSH never links accounts by email.

Registration is **pending**, not inferred from the tenant's public discovery document. The Codex in-app browser reported `Local browser use is disabled in Work settings` during setup on 6 November 2026; no DSH application or credential was created in the Auth0 dashboard by this change. The tenant hostname is configured locally, and both DSH credential fields remain empty.

The login flow verifies signature, exact issuer, DSH audience, expiry, nonce, authorised party and verified email. Auth0 tokens issued for AI Ireland cannot sign into DSH. Invitations and active membership are still required even when the person is already authenticated in the shared Auth0 tenant. No public Auth0 signup grants DSH access.

Google Workspace and Microsoft 365 office consent remains separate. Their client IDs/secrets are for delegated access to those providers' APIs; Auth0 login does not supply those credentials or authorise mail/calendar/file access. The connector callbacks remain `https://dsh.khimba.ai/connections/google/callback` and `https://dsh.khimba.ai/connections/microsoft/callback`. Direct Google/Microsoft login callbacks are no longer used.

Create the first organisation and owner invitation after migration:

```sh
npm run bootstrap -- production --email owner@company.com --name "Company"
```

This creates a local organisation and a seven-day private invitation. It prints the link and sends no email. Each invocation creates a new organisation; use the team UI for invitations to an existing organisation.

The recipient opens the private link and chooses **Sign in with Khimba**. First enrolment requires the unexpired single-use invitation and the same verified email. Treat the invitation link as an access credential. Later logins are bound to the exact Auth0 issuer and subject, with no automatic account linking. The existing Auth0 browser session can provide SSO because the app does not force reauthentication.

The app issues an opaque eight-hour local session. Sign out invalidates that DSH session and closes workspace streams; it leaves the shared Khimba/Auth0 browser session in place. A subsequent sign-in can therefore complete without another password prompt. Removing a member immediately revokes their local access and stops their workspace. There are no enterprise deprovisioning webhooks: disabling an upstream account alone does not instantly revoke an already-issued DSH session. Use local member removal for immediate revocation.

Migration `0002_direct_login.sql` removed the former identity-service columns and webhook table. Migration `0003_auth0_login.sql` permits Auth0 identities and expires old sessions/login transactions while preserving users, memberships, workspaces, office grants and prior identity ownership. Existing direct-provider users would require an explicit identity migration; matching emails never transfer ownership. Production still had no customer identities when this integration was prepared.

Implementation references: [Auth0 regular web application flow](https://auth0.com/docs/get-started/authentication-and-authorization-flow/authorization-code-flow/add-login-auth-code-flow), [ID token validation](https://auth0.com/docs/secure/tokens/id-tokens/validate-id-tokens), and [application settings](https://auth0.com/docs/get-started/applications/application-settings).

## Google Workspace connector

Create a web application OAuth client and enable Gmail, Calendar, Drive, Docs, Sheets and Slides APIs. Add `https://<account-host>/connections/google/callback` as an exact redirect URI. Configure consent branding and the approved beta users/domain. Keep the app's testing/production consent status explicit.

The UI requests capabilities incrementally: mail (`gmail.readonly`), calendar (`calendar.events.readonly`), files (`drive.readonly`, `documents.readonly`, `spreadsheets.readonly`, `presentations.readonly`) plus `openid email profile` for account identification. It requests offline access and uses PKCE. Google restricted scopes can require OAuth verification and a security assessment; do not treat a successful test-user consent as broad production approval.

The gateway offers fixed search/read/export/download operations. Downloaded files are saved locally/R2; source documents remain unchanged. Disconnect blocks broker access immediately and attempts provider revocation. If provider revocation fails, the audit outcome records that a retry/manual provider-consent removal is needed; it is not represented as confirmed provider revocation.

## Microsoft 365 connector

Register a confidential web application with exact redirect `https://<account-host>/connections/microsoft/callback`. Use an organisations-only or specific-tenant authority. Set delegated permissions, not application permissions:

- Base identity: `openid email profile offline_access User.Read`.
- Optional capabilities: `Mail.Read`, `Calendars.Read`, `Files.Read`.
- Administrator-selected SharePoint: `Sites.Read.All`, subject to the customer's consent policy.

No `Mail.Send` or `Files.ReadWrite` permission is requested. Excel files are downloaded and analysed locally; Graph workbook operations that demand write permission are intentionally excluded. Refresh-token rotation is persisted atomically. Concurrent refresh requests share a single exchange, and disconnect prevents a late refresh from resurrecting a grant.

Microsoft disconnect removes app-side access and stored tokens. There is no general delegated-token revocation endpoint used here; the user/admin must remove provider consent in Microsoft to revoke that external grant as well. The UI says this explicitly.

## Build and deploy

```sh
npm ci
npm run check
docker build --platform linux/amd64 -f runtime/Dockerfile -t dsh-office:beta .
docker run --rm --platform linux/amd64 dsh-office:beta python3 runtime/verify-office.py
npm run preflight -- staging
npm run deploy:staging
```

Use separate settings, secrets, OAuth apps and storage for production. Run `node scripts/deploy.mjs production` only after staging acceptance. `npm run build` checks Worker bundling without publishing. Deployment requires Docker and an authenticated Cloudflare CLI with Workers, Containers, D1 and R2 permissions.

If Docker stalls while obtaining a **public** base image and a `docker-credential-desktop get` process is stuck, repair/unlock Docker's credential helper or use a task-specific empty Docker configuration for the public pull. Do not overwrite the user's global Docker configuration. Cloudflare image publishing still requires the intended account credentials.

## Release acceptance

Local verification is recorded in `docs/VALIDATION.md`. Complete these with two invited users in different organisations before customer release:

1. Real Khimba/Auth0 login and local logout, existing-account SSO, verified-email enforcement, invite email mismatch, expired/replayed invitation and local member removal. Verify that a different Auth0 subject or an AI Ireland-audience token cannot take over an existing account. No public signup gains workspace access.
2. Real Google and Microsoft consent, mail/calendar/file search, source links, download, refresh after expiry, partial consent, user-revoked consent and reconnect to a different office account. No write/send scope appears.
3. Request an Office deliverable using a connected source. Reopen the DOCX/XLSX/PPTX/PDF, inspect layout, verify a spreadsheet formula, download it and confirm source files were unchanged.
4. Stop/restart and destroy/recreate a Container. Confirm complete ordered history and generated files restore. An interrupted task must be shown as interrupted rather than automatically restarted or billed again.
5. Use the native Stop control during a model stream and a tool call; then use the account Stop control. Confirm upstream cancellation, no continuing job and a usable saved conversation. Confirm 15-minute run and daily model quota rejection.
6. Attempt cross-user/cross-organisation file/session URLs and replay a workspace ticket on another host. Try fetching an arbitrary external host, metadata address and provider API directly from a Container. Only `office.internal` should succeed.
7. Delete a file, a conversation and all workspace data. Verify missing R2 objects/history, no stale cache restoration and a fresh empty workspace. Review the hourly deletion retry if an R2 deletion was transiently unavailable.
8. Review account and native UI at 1440, 768 and 390 pixels, keyboard navigation, reconnect state, upload failures and empty states. Exercise files near the 50 MiB limit, including simultaneous uploads, against the actual Worker memory limit. Confirm wildcard TLS on workspace hosts and absence of browser console errors.
9. Confirm idle containers stop, the account page does not start a container, and no logs contain prompts, message bodies, token values or document content.

## Retention, deletion and recovery

Saved content is retained until the customer deletes it. Native upload attachments are persisted before their owning message is acknowledged. Session events use ordered SQLite transactions and idempotent identical retries; model/tool dispatch checkpoints fail closed if persistence fails. Files are saved at tool completion and turn completion. Unacknowledged partial output at the instant of a crash may be lost.

File deletion stops the runtime, removes all saved versions under that filename and deletes R2 objects. File tombstones prevent a stale flush from recreating deleted bytes. Conversation deletion removes its log and related cached UI records. Full workspace deletion tombstones the instance, deletes saved objects/history and permits a new empty workspace ID on the next visit. Audit records contain action IDs and outcomes, not document content; they are retained separately. Backups and provider retention are governed by their own policies and are not claimed to be instantly erased.

On model/provider outage, keep saved work and show an actionable retry/reconnect state. Do not turn failures into a fallback provider call without customer disclosure. For an identity or broker incident, remove the affected membership/connection first, stop its container, then rotate the relevant secret and review metadata-only audit entries. Never copy tokens or source contents into an issue.

For rollback, preserve the previous Worker version and image receipt. Roll back application code and the compatible container image together; D1 migrations and saved session format are not automatically reversed. This initial schema is additive. An upstream Harness version change requires new session-format compatibility tests before deployment.
