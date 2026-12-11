# DSH Office

An invited-customer office workspace built on DeepSeek Harness and Cloudflare. The native Harness chat, files, previews and conversation interface is retained. The Reagent landing page provides Google sign-in, organisation selection, invitations, office connections, durable downloads and deletion.

The repository targets fresh installations. See [the operations guide](docs/OPERATIONS.md) for provisioning and [the validation record](docs/VALIDATION.md) for earlier hosted acceptance results.

## Architecture

[![DSH Office architecture. The gateway admits a staff member to their private workspace. A Durable Object controls the Harness container, persists its work and brokers access to models, office connectors and the CRM.](architecture.svg)](architecture.svg)

Follow a staff member drafting a property report. The gateway checks their session and agency membership, then routes the request to their workspace. Harness runs the document tools there. When it needs property facts or a model response, it calls back to the workspace broker. The finished draft stays in the staff member’s private files until they explicitly share it.

- **A workspace belongs to one person in one organisation.** Someone working for two agencies gets a separate conversation history, file namespace and runtime in each. The container can reach only the internal broker. The broker checks the calling container’s identity and the identifier issued for its current start, so a replaced runtime cannot keep making calls. Provider keys and OAuth grants stay on the Worker side of that boundary. [Workspace lifecycle](apps/gateway/src/workspace-runtime.ts) · [Broker](apps/gateway/src/workspace.ts) · [Grant vault](apps/gateway/src/vault.ts)
- **Compute can stop while work persists.** The workspace Durable Object keeps ordered conversation events and file metadata in SQLite. Private R2 holds the file bytes. An idle container can shut down, at the cost of a cold start when work resumes. The runtime verifies restored files against their recorded digests before using them. [Workspace store](apps/gateway/src/workspace-store.ts) · [File persistence and restore](packages/hosted-office/src/files.ts)
- **Property facts have one owner.** CRM owns property and people records. DSH owns marketing materials, campaign approvals and generated outputs. A campaign records the CRM property ID and source revision, so a changed property fact makes earlier campaign content stale. If CRM is unavailable, operations that need current facts stop. Agency brochure jobs run separately from staff workspaces, with their own retry and delivery lifecycle. [Data ownership](docs/DATA-OWNERSHIP.md) · [Brochure job lifecycle](docs/CRM-BROCHURE-JOBS.md)

## What is included

- Pinned DeepSeek Harness `0.2.3-alpha.4`, native web UI and a curated office preset.
- Word, Excel and PowerPoint skills; PDF workflow; bundled Python libraries; LibreOffice conversion, recalculation and page rendering.
- Google OpenID Connect login with PKCE, verified ID tokens, opaque HTTP-only sessions and invitation-only membership.
- Accepting an invitation provisions a private workspace for that user in the organisation. After sign-in and any organisation selection, the private workspace opens. Agencies with Estate Agents enabled start on Properties inside the workspace. Account settings are available from the profile row at the bottom of the workspace sidebar and via `/#settings`; generated downloads remain in Work. Startup failures offer retry and account settings.
- Separate read-only Google Workspace and Microsoft 365 connectors expose office tools to the model. Microsoft account sign-in is marked **Coming soon**.
- Selectable direct DeepSeek or OpenRouter model proxy; upstream API keys remain in the Worker.
- OpenRouter-hosted web search and page fetch, bounded per model request and requiring no separate search or fetch credentials. The workspace Container remains network locked.
- Native Automation tasks for one-off and recurring work, created from the UI or through chat and retained in durable workspace storage. A due task wakes an idle workspace automatically.
- One Cloudflare Container and SQLite Durable Object per person per organisation, with a separate browser hostname. Model and provider secrets remain in the Worker and grant vault.
- Ordered, retry-safe session events and native workspace metadata in Durable Object storage. Files and native attachments persist in private R2. A runtime restores files before loading Harness and saves generated files at tool boundaries.
- Default limits: 10 running containers, 100 model requests per organisation per UTC day, one active task per workspace, 15-minute task limit, 30-minute idle shutdown, 50 MiB per file, 1 GiB saved files and 256 MiB conversation/metadata storage per workspace.
- Account controls for downloading/deleting files, deleting conversations, deleting all workspace data, managing connections, creating invitation links and removing member access.
- Office-focused workspace navigation for Today, To-Do, Calendar, Properties, People, Website, Scheduled tasks, Email, Settings and Agency Brand, with Connections in Settings; recent-work Resume links, unsent starter drafts, and separate source files and generated deliverables.
- A shared warm editorial appearance across the account page and native workspace. Settings → Appearance offers System, Light and Dark colour schemes.

There is no billing or public signup flow. No mail-send or connected-file-write tools are exposed, and no real provider calendar is written; the private synthetic calendar can be created, updated and deleted only in mock sources that allow writes. Arbitrary plugin installation is disabled in the curated profile.

## Repository

| Path | Purpose |
| --- | --- |
| `apps/gateway/src` | Worker routes, identity, encrypted grant vault, MCP read broker and workspace Durable Object |
| `apps/frontend` | Owned account, agency and workspace views (built to `dist/frontend`) |
| `packages/hosted-office` | Harness persistence, storage, file/attachment durability and task lifecycle plugin |
| `runtime` | Pinned container image, native Harness bridge, preset and document verification |
| `db/schema.sql` | Current schema for an empty D1 database |
| `tests` | Isolation, consent scopes, grant races, durability, quotas and gateway checks |
| `docs/OPERATIONS.md` | Provisioning, provider setup, deployment and acceptance procedure |

## Local development

Put the [pinned SwiftLint version](apps/ios/README.md#lint) on your PATH before
running the repository checks.

```sh
npm ci
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install --requirement requirements-lint.txt
npm run check
npm run db:local
npm run dev
```

CI, the runtime base image and the project runner pin Node 26.14.0. The production image and CI pin Python 3.15.2. Docker must be available for Cloudflare's local Container runtime. No provider credentials are bundled. Copy `.dev.vars.example` to `.dev.vars` and set public client IDs in local Wrangler configuration to exercise real login locally.

Run `npm run db:local` once per fresh local D1 database.

`npm run lint` runs the file and style checks, ESLint, Ruff and SwiftLint. Lint failures block `npm run check`, CI and deployment. ESLint and SwiftLint also fail on warnings. TypeScript checks include unhandled promises, async callbacks in synchronous APIs, incomplete switches, deprecated APIs and explicit `any` in production; gateway and package code also checks unsafe assignments, member access, arguments, calls and returns. Runtime, scripts and shared JavaScript have type-aware promise checks. `npm run typecheck:javascript` typechecks the repository JavaScript, checks source coverage, and is included in `npm run typecheck`. Runtime JavaScript also checks implicit types, except for the estate server, which remains under the general JavaScript check while its typing is completed. JavaScript uses browser or Node globals according to where it runs. Ruff checks Python imports, common bugs, security issues, async code and timezone handling against the runtime's Python 3.15 target.

ESLint rejects inline configuration and the Ruff check ignores source-level suppressions. Keep any necessary exceptions in the relevant root lint configuration, scoped to the affected files and rules, with a reason. The explicit `any` exception is limited to test files.

`npm run check` is the local gate (tables, ownership, lint, typecheck, unit tests, build), but it is not the full release gate: the Python estate renderer tests (`npm run test:estate-runtime:unit` for the fast unit suite, `npm run test:estate-runtime` for full qualification, both needing the runtime Python libraries and fonts), the browser suites and `npm run test:session-recovery` run separately and in CI.

`npm run smoke` starts the **native Harness UI against a synthetic local persistence/MCP/model fixture**, at `http://localhost:8080`. It uses only `.data/smoke` and does not call provider APIs. This is useful for integration debugging; it bypasses the account gateway and must remain bound to loopback. Stop it with Ctrl-C.

Open that address in a browser and submit a test message as well as running the API verifier. Server readiness and API responses do not establish that all browser plugins activated. The hosted profile supplies a read-only `settings.describe` bridge for the native UI foundations; settings mutation and credential-management controllers remain disabled.

With that fixture running, `node_modules/node/bin/node scripts/verify-native.mjs` tests a real native session, mock streaming, durable input acknowledgement and input retry deduplication. Stop/restart `npm run smoke`, then run the verifier with `--resume` to check continuation of the same saved conversation. `OFFICE_SMOKE_DATA` selects a separate synthetic fixture directory when needed.

```sh
docker build --platform linux/amd64 -f runtime/Dockerfile.base -t dsh-office-runtime-base:local .
docker build --platform linux/amd64 -f runtime/Dockerfile -t dsh-office:beta .
docker run --rm --platform linux/amd64 dsh-office:beta python3 runtime/verify-office.py
```

The final command creates synthetic DOCX/XLSX/PPTX files, reopens them, converts all three to PDF, checks extracted text, recalculates an Excel formula and renders a PDF page. `npm run build` verifies the Worker bundle. Image qualification is a separate check.

## Deployment

Follow [the operations guide](docs/OPERATIONS.md). Start with `deployment.example.json`, create the required secrets locally, provision D1/R2 and initialise the empty D1 database before deploying.

`CRM_BRIDGE_SECRET` is optional. If set, both CRM-to-DSH bridge entrypoints require the same value in the `x-dsh-bridge-secret` request header. The current CRM integration does not send that header, so enabling the secret before updating and configuring CRM will break brochure, provider and CRM AI bridge requests. Coordinate the caller update and secret rollout before enabling it.

```sh
npm run db:init -- staging # once, for a newly created empty database only
npm run db:verify -- staging
npm run preflight -- staging
npm run deploy:staging
```

The former `db:remote` command was removed because its name did not distinguish destructive initialisation from read-only verification. Use `db:init` only for a newly created database and `db:verify` for existing targets.

Deployment checks configuration and credentials, runs the build and tests, uploads the Worker and container images, and verifies the public health endpoint.

The explicit `setupOnly: true` publication mode requires the encryption key but permits missing provider credentials. It keeps all private and authentication routes closed; workspace routing can be enabled separately for DNS/TLS qualification. Current production configuration is in the ignored `deployment.production.json`; fill or remotely provision the required provider credentials. See the operations guide before changing `setupOnly` to `false`.

For Website administration, an operator may add `websitePublicOrigins` to the deployment settings as a JSON object mapping each verified CRM website site ID to its public HTTPS origin, for example `{"example-site":"https://agency.example"}`. Confirm each site ID belongs to the intended agency and that the origin serves that site's website before deployment. Values are origins only, without credentials, paths, query strings or fragments. The setting defaults to an empty map, which hides live-site links; it must not contain website credentials or other secrets. The deployment generator passes the validated map to the Worker as `WEBSITE_PUBLIC_ORIGINS`.

## Validation

Run `npm run check`, `npm run test:session-recovery` and `npm run test:estate-runtime`. The estate runtime check also needs the Python libraries and fonts described in [the estate guide](docs/ESTATE-AGENTS.md). Follow the operations guide for authenticated acceptance on the target deployment.

## Upstream and licences

Harness is an upstream preview release, pinned in `upstream.lock.json` and `package-lock.json`. It is not the tenant security boundary. Cloudflare hosting isolation and the Worker broker provide that boundary. Preserve the upstream MIT licence and dependency notices when distributing builds; LibreOffice Kit is MPL-2.0 and bundles additional notices.

Primary references: [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), [Cloudflare Containers](https://developers.cloudflare.com/containers/), [Google OAuth web applications](https://developers.google.com/identity/protocols/oauth2/web-server), [Microsoft identity platform](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow).

## Estate agents

The optional `@dsh-office/estate-agents` plugin adds shared Irish residential property records and versioned marketing packs. Open **Properties** in the account UI to enable it for an agency, then upload material under **Agency brand**. An owner/admin reviews the proposed design rules and sample outputs before activation; active agency members can review facts and approve individual campaign versions.

Campaigns include listing copy, PDF/Word brochures, a window card, social graphics/captions and an approval email draft. Publication remains manual. Dedicated property jobs share neither private Office files nor private conversations. See [the estate agents guide](docs/ESTATE-AGENTS.md) for architecture, limits and rollout checks.
