# DSH Office

An invited-customer office workspace built on DeepSeek Harness and Cloudflare. The native Harness chat, files, previews and conversation interface is retained. A small account application adds Khimba sign-in through the existing Auth0 tenant, organisation selection, invitations, office connections, durable downloads and deletion.

Published at **https://dsh.khimba.ai** in setup-only mode. The account page is live; sign-in, connectors and private workspaces remain disabled until provider credentials and workspace wildcard DNS/TLS are configured. Real Auth0, Google, Microsoft and DeepSeek integrations have not been qualified. Complete the acceptance checks before inviting customers.

## What is included

- Pinned DeepSeek Harness `0.2.2-rc.1`, native web UI and a curated office preset.
- Word, Excel and PowerPoint skills; PDF workflow; bundled Python libraries; LibreOffice conversion, recalculation and page rendering.
- Direct Google/Microsoft OpenID Connect login with PKCE, verified signed ID tokens, opaque HTTP-only sessions, invitation-only membership and local organisation roles.
- Separate read-only Google Workspace and Microsoft Graph connectors, exposed to the model as MCP tools. Office account consent is separate from app login.
- One Cloudflare Container and SQLite Durable Object per person per organisation, with a separate browser hostname. Model and provider secrets remain in the Worker and grant vault.
- Ordered, retry-safe session events and native workspace metadata in Durable Object storage. Files and native attachments persist in private R2. A runtime restores files before loading Harness and saves generated files at tool boundaries.
- Default limits: 10 running containers, 100 model requests per organisation per UTC day, one active task per workspace, 15-minute task limit, five-minute idle shutdown, 50 MiB per file, 1 GiB saved files and 256 MiB conversation/metadata storage per workspace.
- Account controls for downloading/deleting files, deleting conversations, deleting all workspace data, managing connections, creating invitation links and removing member access.

There is no billing or public signup flow. No mail-send, calendar-write or connected-file-write tools are exposed. Arbitrary plugin installation is disabled in the curated profile.

## Repository

| Path | Purpose |
| --- | --- |
| `apps/gateway/src` | Worker routes, identity, encrypted grant vault, MCP read broker and workspace Durable Object |
| `apps/gateway/public` | Account and connection screens |
| `packages/hosted-office` | Harness persistence, storage, file/attachment durability and task lifecycle plugin |
| `runtime` | Pinned container image, native Harness bridge, preset and document verification |
| `migrations` | D1 account and connection metadata |
| `tests` | Isolation, consent scopes, grant races, durability, quotas and gateway checks |
| `docs/OPERATIONS.md` | Provisioning, provider setup, deployment and acceptance procedure |

## Local development

```sh
npm ci
npm run check
npm run db:local
npm run dev
```

Node 24.9+ is required. The project pins a local Node 24.13 binary; the runner scripts use it. Docker must be available for Cloudflare's local Container runtime. No provider credentials are bundled. Copy `.dev.vars.example` to `.dev.vars` and set public client IDs in local Wrangler configuration to exercise real login locally.

`npm run smoke` starts the **native Harness UI against a synthetic local persistence/MCP/model fixture**, at `http://localhost:8080`. It uses only `.data/smoke` and does not call provider APIs. This is useful for integration debugging; it bypasses the account gateway and must remain bound to loopback. Stop it with Ctrl-C.

With that fixture running, `node_modules/node/bin/node scripts/verify-native.mjs` tests a real native session, mock streaming, durable input acknowledgement and input retry deduplication. Stop/restart `npm run smoke`, then run the verifier with `--resume` to check continuation of the same saved conversation. `OFFICE_SMOKE_DATA` selects a separate synthetic fixture directory when needed.

```sh
docker build --platform linux/amd64 -f runtime/Dockerfile -t dsh-office:beta .
docker run --rm --platform linux/amd64 dsh-office:beta python3 runtime/verify-office.py
```

The second command creates synthetic DOCX/XLSX/PPTX files, reopens them, converts all three to PDF, checks extracted text, recalculates an Excel formula and renders a PDF page. `npm run build` verifies the Worker bundle without rebuilding the container; image qualification is a separate check.

## Deployment

Follow [the operations guide](docs/OPERATIONS.md). Start with `deployment.example.json`, create the four secrets locally, provision D1/R2, then run:

```sh
npm run preflight -- staging
npm run deploy:staging
```

Deployment stops when configuration or credentials are missing. It does not expose a partially authenticated customer workspace. The deployment command runs the checks, applies migrations, uploads secrets with the Worker/container deployment and checks the public health endpoint.

The explicit `setupOnly: true` publication mode requires the encryption key but permits missing provider credentials. It keeps all private and authentication routes closed and publishes only the account domain. Current production configuration is in the ignored `deployment.production.json`; fill provider credentials in the mode-0600 `.secrets.production.json`. See the operations guide before changing `setupOnly` to `false`.

## Current validation

The local automated suite and Worker build pass. The native Harness API accepted a session and mock streamed response, then resumed the same conversation after a runtime restart with contiguous event history. The Linux/amd64 image passed the document conversion/recalculation/rendering qualification.

These results establish local integration only. The browser visual review, real OAuth consent/revocation, real model streaming, Cloudflare outbound isolation, wildcard TLS, hosted idle shutdown and hosted restart/cancellation still require the staging checks in the operations guide.

## Upstream and licences

Harness is an upstream preview release, pinned in `upstream.lock.json` and `package-lock.json`. It is not the tenant security boundary. Cloudflare hosting isolation and the Worker broker provide that boundary. Preserve the upstream MIT licence and dependency notices when distributing builds; LibreOffice Kit is MPL-2.0 and bundles additional notices.

Primary references: [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), [Cloudflare Containers](https://developers.cloudflare.com/containers/), [Google OAuth web applications](https://developers.google.com/identity/protocols/oauth2/web-server), [Microsoft identity platform](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow).
