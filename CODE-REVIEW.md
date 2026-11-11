# Code review — dsh-office

- **Date:** 2026-11-11
- **Repository:** `/Users/stevenkearney/dev/dsh`
- **Baseline: the tree moved during review.** Dispatch HEAD was `eaa1710` (clean). The
  shared workspace was then amended to `c60dd06` ("yup", local main), entered a conflicted
  merge (`MERGE_HEAD fd826ac` / origin-main, 30–34 unmerged paths), and landed as merge
  commit `c5e572c` ("Merge origin/main and reconcile the local workspace snapshot").
- **Consequence:** this document is two reviews stitched together. Findings marked
  **@c60dd06** were verified on the pre-merge local main and are listed under
  *Resolved by merge* when they no longer hold. Findings marked **@c5e572c** were
  re-verified against current HEAD bodies/lines during synthesis (see *Checks run*).
- **Working tree at synthesis:** HEAD `c5e572c` plus uncommitted work not part of HEAD:
  modified `scripts/build.mjs`, untracked `runtime/email-client-ui.mjs`,
  `runtime/patch-email-client.{mjs,d.mts}`, `tests/email-client-patch.test.ts`.
  No finding below depends on those files; no code file was edited by any reviewer.
- **Verdict:** `complete=false`. The full `npm run check` gate was never run at HEAD,
  and the merged CRM surface was not fully inspected by any lens (see *Checks run and
  gaps*). One conditional P0 survives; all pre-merge P1 governance findings are resolved
  by the merge if it landed as committed.

## Method

Six parallel review lenses plus an adversarial critic, then this synthesis:

1. **Lens 1 — Architecture map** (prior result 1): module boundaries, `Env` parsing,
   guards, public JS, src-vs-dist contracts.
2. **Lens 2 — Tests / security / ownership** (prior result 2): gates, `AGENTS.md`
   table-permission and property-ownership contracts, navigation rules.
3. **Lens 3 — Performance** (prior result 3): hot paths, list endpoints, email scans.
   Self-rated `complete=false`: newly appeared CRM modules were not yet inspected.
4. **Lens 4 — Modularity / competing implementations** (prior result 4).
5. **Lens 5 — Correctness** (prior result 5): re-verified every cited finding against
   `c5e572c` bodies; ran `node`/zod probes.
6. **Lens 6 — Dead code** (prior result 6): findings pinned to a read-only extraction
   of the `c60dd06` tree at `/tmp/dsh-c60`, each rechecked against `c5e572c`.
7. **Critic** (prior result 7): re-opened current-HEAD bodies for every P0/P1/P2 claim
   and ran independent probes (zod partial+default repro, `check:tables`,
   `check:ownership`, greps). Claims the critic refuted are dropped (see *Dropped
   claims*); overlapping findings across lenses (property list, email, src–dist,
   god modules, `Number()` parsing) are deduplicated into single entries below.

**Handoff limitation (recorded, not hidden):** the runtime handoff for this synthesis
carried only the compact notes quoted per lens; all seven full prior payloads were
retained as `result belongs to another parent Run or Workflow` with no readable parts
and `contents uninspected`. Synthesis therefore re-opened the current-HEAD source for
every surviving finding before listing it. Pre-merge-only detail that could not be
re-read is confined to *Resolved by merge* and *Checks run and gaps* and is attributed
to its lens rather than presented as inspected evidence.

## Findings

Severity order: P0 > P1 > P2 > P3. **Counts: P0: 1, P1: 0, P2: 6, P3: 4.** Opportunities
are counted separately (OPP: 4) and are not defects.

### P0-1 — Property PATCH silently wipes confirmed facts (`facts` default injection) @c5e572c, conditional

- **Path:** `apps/gateway/src/estate-agents.ts:92` (`facts:factsValue.default({})`),
  `apps/gateway/src/estate-agents.ts:94` (`const mutableProperty = propertyInput.partial().extend({...})`),
  PATCH handler `apps/gateway/src/estate-agents.ts:344-350`
  (`const {revision,...changes}=input; crmPropertyUpdate(...,{changes,...})`).
- **What fails, in which scenario:** Any `PATCH /properties/:id` that omits `facts`
  (e.g. a price-only or address-only edit — the normal case). zod 4 `.partial()` makes
  fields optional but retains `.default({})`, so the parsed input *contains*
  `facts: {}` even though the client never sent it. The handler forwards `changes`
  (input minus `revision`) verbatim to `property.marketing.update`. The local fallback
  `facts:input.facts??json(current.facts_json,{})` (line 346) cannot rescue this:
  `{}` is not nullish, and in any case `values` is only used for listing-type
  validation — it is `changes`, not `values`, that goes on the wire.
- **Why it matters:** Under this repo's executable CRM contract, a *present* `facts`
  key means *replace*: the test double at `tests/estate-agents.test.ts` (CRM fixture,
  `property.marketing.update` branch) does
  `facts_json: changes.facts===undefined ? row.facts_json : JSON.stringify(changes.facts)`,
  and treats `facts` presence as a material change, resetting `status` to `draft` and
  `facts_status` to `unconfirmed`. Pre-CRM local behaviour matched. Result: an innocent
  metadata edit destroys confirmed property facts and un-confirms the property, bumping
  the revision — silent data loss on the canonical record, with campaigns pinned to the
  old revision downstream.
- **Condition:** Severity is P0 *if* the real CRM service behind `env.CRM`
  (`apps/gateway/src/crm-property-store.ts:41-47`, Fetcher to `https://crm.internal/...`)
  implements the same "present = replace" semantics. That service is outside this repo
  and could not be inspected. If the real CRM instead ignores/merges `{}`, this
  downgrades to a contract smell. It must be confirmed either way before release —
  the client must not depend on the server being forgiving.
- **Minimal fix direction:** Do not derive the PATCH schema from the create schema.
  Give the update path its own schema with `facts: factsValue.optional()` (no default),
  or strip `facts` from `changes` when absent from the raw request body. Keep
  `.default({})` on the create schema only. Add a regression test: PATCH without
  `facts` must send no `facts` key and must preserve `facts_json`/`facts_status`.
- **Evidence:** Independently reproduced three times (correctness lens, critic, and
  synthesis). Synthesis probe with the repo's zod 4.1.12 mirroring the exact schema
  (base `.strict()` → `.partial().extend({revision, status:z.literal('draft')})`):
  `mut.parse({revision:2})` printed `{"facts":{},"revision":2}` with
  `'facts' in out === true`. Bodies re-read at `c5e572c` during synthesis.

### P2-1 — `boundedBody` fails open on `NaN` limits from raw `Number(env.*)` @c5e572c

- **Path:** `apps/gateway/src/security.ts` (`boundedBody`: `if (Number(...content-length...) > maximum)` and
  `if (size > maximum)`); call sites `apps/gateway/src/estate-agents.ts:370`
  (`boundedBody(c.req.raw, Number(env.MAX_FILE_BYTES))`), `apps/gateway/src/index.ts:202`
  (same pattern), `apps/gateway/src/estate-draft-material.ts:64`
  (`Math.min(Number(c.env.MAX_FILE_BYTES), 50*1024*1024)` — `Math.min(NaN, x)` is also `NaN`).
- **What fails:** If `MAX_FILE_BYTES` is unset, empty, or non-numeric in any environment,
  `Number(...)` yields `NaN` (or `0` for `""`). Every comparison against `NaN` is `false`,
  so both the declared-length check and the streaming size check in `boundedBody` never
  fire: the request/response body is buffered without bound. A misconfigured deploy
  turns every "bounded" upload into an unbounded memory read.
- **Why it matters:** This is the only size defence on those routes; failing open on a
  config typo is worse than failing closed. The repo already has the correct helper —
  `integerLimit(value, fallback, maximum)` in `security.ts:47`, which throws on invalid
  input — and uses it correctly at `apps/gateway/src/mcp.ts:72` and
  `apps/gateway/src/workspace.ts:470,527`. The estate/index routes bypass it.
- **Minimal fix direction:** Route all three call sites through `integerLimit` (same
  fallback/maximum as `mcp.ts:72`), and harden `boundedBody` itself to reject a
  non-finite or non-positive `maximum` so future callers cannot fail open.
- **Evidence:** Call sites and `boundedBody`/`integerLimit` bodies read at `c5e572c`
  during synthesis; `grep Number(env|Number(c.env` enumerated every raw site.
  (Related lower-severity raw-`Number()` sites that do not guard bodies are P3-3.)

### P2-2 — Property list loads the whole collection, then filters in memory @c5e572c

- **Path:** `apps/gateway/src/estate-agents.ts:258`
  (`for(let page=0;page<20;page++) crmPropertyList(...,{limit:100})`, accumulate all),
  followed by in-memory `filter` on type/category/status, `estateWorkflowRows(...)`
  enrichment over the full match set, then `.slice(0,200)` and a cover-asset query.
- **What fails:** `GET /properties` fetches up to 2,000 CRM rows (20 sequential pages)
  on every request, filters and joins workflow state in the Worker, and returns at most
  200. Latency and CRM load grow with total portfolio size, not page size; beyond 2,000
  properties the handler throws `503 'The property collection is too large to load safely.'`
  — i.e. the list simply stops working for a large agency. Only `q` is pushed to the CRM
  (`property.marketing.list` input is `{query?, after?, limit?}`,
  `apps/gateway/src/crm-property-store.ts:67-70`); type/category/status/workflow are not.
- **Why it matters:** Plausible-at-scale performance defect plus a hard functional ceiling.
  Reported independently by the architecture, performance, and modularity lenses;
  deduplicated here into one finding.
- **Minimal fix direction:** Push type/category/status filters and cursor pagination into
  the CRM list operation (requires CRM-side contract change — see open questions), and
  paginate the gateway response instead of materialising the collection. Short term:
  fetch pages lazily and stop once 200 post-filter rows are collected, rather than
  draining the collection first.
- **Evidence:** Handler body read at `c5e572c` during synthesis.

### P2-3 — Two sources of truth for package contracts: `src/` and committed `dist/` @c5e572c

- **Path:** `packages/estate-agents/package.json:6-7`, `packages/crm-tools/package.json:6-10`,
  `packages/hosted-office/package.json:6-9` — all point `main`/`exports`/`types` at
  `./dist/*.js`; `packages/estate-agents/dist/index.js` is tracked in git
  (`git ls-files` lists it) even though `git check-ignore` reports the path as ignored.
- **What fails:** Consumers resolve the *built* artefact, reviewers and `tsc -p` read the
  *source*. A committed-but-ignored `dist/` can silently diverge from `src/` (stale build
  checked in once, never refreshed, or refreshed without the matching source), and nothing
  in the `check` chain (`package.json:25`) rebuilds the packages and diffs the output.
  Typecheck passing proves the source compiles; it does not prove the shipped `dist/`
  matches it.
- **Why it matters:** Dual-contract drift is exactly the class of bug that passes review
  and fails at runtime. Reported by architecture and modularity lenses; deduplicated.
- **Minimal fix direction:** Pick one: either stop tracking `dist/` and build it in
  `npm run build`/CI before tests run, or keep it tracked and add a freshness gate
  (build to a temp dir, `diff -r` against committed `dist/`) inside `npm run check`.
- **Evidence:** `package.json` exports and `git ls-files`/`git check-ignore` output
  observed at `c5e572c` during synthesis. Whether the committed `dist/` currently matches
  `src/` was **not** verified — no rebuild was run (see gaps).

### P2-4 — God modules concentrate routing, storage, jobs, and rendering @c5e572c

- **Path:** `apps/gateway/src/estate-agents.ts` (1,012 lines), `apps/gateway/src/workspace.ts`
  (816 lines), `apps/gateway/src/crm-integration.ts` (701 lines), `apps/gateway/src/index.ts`
  (490 lines). `estate-agents.ts` alone mixes Hono routes, zod contracts, D1 SQL, CRM
  calls, Durable-Object job processing (`EstateJob`, `processEstateJobs`), file staging,
  thumbnails, and retention sweeps — much of it in single-line compressed style.
- **What fails:** Nothing at runtime today; what fails is reviewability and safe change.
  The P0 above survived precisely because create/update schemas, the PATCH handler, and
  the CRM wire shape live hundreds of lines apart in one file with no unit-testable seam.
  Conflict risk was demonstrated during this very review: these files were among the
  30+ merge conflicts.
- **Why it matters:** Every future estate/CRM change pays the comprehension and
  merge-conflict tax; blast radius of any edit is the whole feature. Reported by
  architecture and modularity lenses; deduplicated.
- **Minimal fix direction:** Split along existing seams without behaviour change:
  schemas/views, property routes, campaign routes, job runner, retention. Do it after
  the P0 fix and its regression test land, so the refactor has a safety net.
- **Evidence:** `wc -l` at `c5e572c` during synthesis (counts above).

### P2-5 — Governance guards are regex scanners, not parsers @c5e572c

- **Path:** `scripts/property-ownership.mjs` (`extractTables`: `/CREATE\s+TABLE.../giu`
  over raw source, hand-rolled balanced-paren walk), `scripts/table-permissions.mjs`
  (`extractTableDeclarations`: same approach). Both scan `db, apps, packages, runtime,
  scripts` for `.sql/.ts/.js/.mjs/.mts/.py` and ignore `dist/`, `node_modules/`, `.data/`.
- **What fails:** The table-permission and property-ownership contracts in `AGENTS.md`
  are enforced by pattern-matching source text. A table created via string concatenation,
  a template literal split across expressions, an ORM/DDL builder, or code inside the
  ignored `dist/` trees is invisible to the guard; conversely, `CREATE TABLE` inside a
  comment or test string can false-positive (partly mitigated by comment stripping in
  `normaliseSql`). The guards also cannot see runtime DDL issued by the external CRM.
- **Why it matters:** These guards are load-bearing: `npm run check` runs them first
  (`package.json:25`) and the deploy script runs the same chain. A regex guard that
  passes gives false confidence that no unapproved table or second property master
  exists. This is a fragility finding, not an observed bypass — both guards pass at HEAD
  (see *Checks run*) and mutation tests exist per `AGENTS.md`.
- **Minimal fix direction:** Keep the fast regex pass, but back it with one authoritative
  check: extract the table inventory from the actual D1 schema/migrations (`db/schema.sql`
  parsed as SQL) and assert the register equals it; document the known blind spots
  (dynamic DDL, `dist/`, external CRM) in `docs/DATA-OWNERSHIP.md`.
- **Evidence:** Guard sources read (headers/extractors) and both guards executed green
  at `c5e572c` during synthesis.

### P2-6 — ~10.9k lines of untyped browser JS render via `innerHTML` @c5e572c

- **Path:** `apps/gateway/public/*.js` (10,878 lines total at HEAD, incl. `app.js`,
  `crm-properties.js` 864 lines, `crm-panel.js` 803, `crm-people.js` 738); 18 `innerHTML`
  assignments across the directory; `confirmDialog(html)` at
  `apps/gateway/public/app.js:148` injects caller-supplied markup verbatim.
- **What fails:** No typechecking covers this surface (`npm run typecheck` covers the
  root and package `tsconfig`s only; these files are plain JS served as-is). Escaping
  relies on every call site remembering `esc(...)` — observed call sites in `app.js` do
  escape interpolated values (`esc(me.user.email)`, `esc(result.url)`, `esc(error)` in
  `email.js:31`), but the pattern is one forgotten interpolation away from stored/
  reflected XSS in an authenticated office app, and there is no lint rule forcing it.
- **Why it matters:** Largest untyped surface in the repo and the only one rendering
  other users' data (property addresses, people names, email subjects) into the DOM.
- **Minimal fix direction:** Cheapest first: add an ESLint rule banning raw `innerHTML`
  assignment outside a single `setHtml`/`esc`-checked helper. Longer term: `// @ts-check`
  + JSDoc types or a TS build for `public/` (see OPP-4).
- **Evidence:** Line counts and `innerHTML` grep at `c5e572c` during synthesis. No
  concrete unescaped sink was confirmed — this is a systemic-risk P2, not a proven XSS.

### P3-1 — Dead export alias `crmPropertyApplySuggestions` @c5e572c

- **Path:** `apps/gateway/src/crm-property-store.ts:99`
  (`export const crmPropertyApplySuggestions = crmPropertySuggest;`).
- **What fails:** Nothing at runtime. Repo-wide search finds zero importers; callers use
  `crmPropertySuggest` directly. The alias suggests a second, distinct operation exists.
- **Fix:** Delete the alias (or, if an external consumer exists outside this repo,
  deprecate with a comment naming it). Type-only unused exports were excluded from this
  lens by design (erased at runtime).
- **Evidence:** `grep -rn crmPropertyApplySuggestions` across `apps/ packages/ tests/`
  at `c5e572c` during synthesis: definition only. (Dead-code lens, rechecked at HEAD;
  its remaining P3s were reported as persisting at HEAD with shifted line numbers, but
  their full list was in the unreadable handoff payload — see gaps. Only items
  re-verified during synthesis are listed here.)

### P3-2 — Competing email implementations @c5e572c (+ uncommitted WIP)

- **Path:** `apps/gateway/src/email.ts` (223 lines, real Google/Microsoft fetch via
  `boundedBody`), `apps/gateway/src/email-mock.ts` (143 lines, demo mailbox),
  `apps/gateway/public/email.js` (workbench opener), `runtime/email-demo-transport.mjs`,
  plus uncommitted `runtime/email-client-ui.mjs` / `runtime/patch-email-client.mjs` and a
  modified `scripts/build.mjs` in the working tree. Incoming branch commit `fd826ac` is
  titled "Replace custom inbox with native dsh-email workbench".
- **What fails:** No single owner for "email". Provider fetch, demo transport, and UI
  patching live in three places with separate pagination/escaping conventions, and the
  replacement is mid-flight (untracked files + build patching). Reviewers cannot tell
  which path is canonical without tracing the build script.
- **Fix:** Finish or revert the workbench replacement as one commit; delete whichever
  of the custom-inbox paths it supersedes in the same commit. Do not leave both live.
- **Evidence:** File inventory and `git status` at synthesis; `fd826ac` subject from
  `git log`. Reported by modularity and performance lenses; deduplicated.

### P3-3 — Remaining raw `Number(env.*)` sites (non-body) @c5e572c

- **Path:** `apps/gateway/src/crm-integration.ts:580` (`Number(env.MAX_RUN_SECONDS || 900)`),
  `apps/gateway/src/estate-agents.ts:999` (`Number(env.MAX_RUN_SECONDS||900)`),
  `apps/gateway/src/estate-container.ts:32,50` (`Number(this.env.MAX_RUN_SECONDS || 900) * 1000`
  as `AbortSignal.timeout`), `apps/gateway/src/estate-voice.ts:649`
  (`Number(env.ESTATE_VOICE_DAILY_MINUTES ?? 120)`).
- **What fails:** A non-numeric value yields `NaN`: cutoff arithmetic silently produces
  `NaN` timestamps (comparisons false → retention/reservation logic misbehaves), and
  `AbortSignal.timeout(NaN)` coerces to `0` (immediate abort). Degraded, confusing
  failures instead of a clear config error. `|| 900` only covers empty/unset, not garbage.
- **Fix:** Use `integerLimit` (as `workspace.ts:315` already does for `MAX_RUN_SECONDS`).
- **Evidence:** `grep` enumeration at `c5e572c` during synthesis.

### P3-4 — Demo mailbox scans and re-parses the full corpus per request @c5e572c

- **Path:** `apps/gateway/src/email-mock.ts:106-118` (`messages.map(row).filter(...)` with
  `Date.parse` per message per request, then `slice`).
- **What fails:** O(corpus) mapping, filtering, and date parsing on every list/search
  call, with no precomputed index. Bounded impact today because the demo corpus is a
  fixed in-memory fixture — hence P3 — but the pattern must not be copied into the real
  email path (see P3-2).
- **Fix:** Precompute `row` views + parsed timestamps once at module load.
- **Evidence:** Body read at `c5e572c` during synthesis. (Performance lens: all its
  findings were calibrated P2/P3 perf-at-expected-scale, not correctness bugs.)

## Resolved by merge — not findings at `c5e572c`

Pre-merge findings (**@c60dd06**, lenses 1, 2, 4, 6) that the incoming branch
(`62f7dbe` "Make CRM the sole property authority and retire plugin master", `720af3e`
"Require explicit user approval before introducing tables", merged in `c5e572c`)
already implements. Marked **RESOLVED**; not counted above. Re-verify after any future
conflict resolution that touches these files — the merge had 30+ conflicts in exactly
the governance surface, which the tests/security lens flagged as the single
highest-risk step of the merge itself.

- **RESOLVED — Local `estate_properties` master contradicts the CRM-ownership contract.**
  At `c60dd06` the live estate code still owned property facts locally. At `c5e572c`:
  `grep -rn estate_properties apps/ packages/ db/schema.sql` returns nothing;
  properties are read/written only through the CRM Fetcher in
  `apps/gateway/src/crm-property-store.ts`, which fails closed (`503`) when `env.CRM`
  is absent — no runtime read/write fallback, per `AGENTS.md`.
- **RESOLVED — No table-permission / property-ownership enforcement in the check chain.**
  At `c5e572c`: `docs/table-permissions.json`, `docs/TABLE-APPROVALS.md`,
  `docs/property-ownership.json` exist; `package.json:25` runs `check:tables` and
  `check:ownership` first in `npm run check`. Both guards pass at HEAD (synthesis run).
  (Their regex implementation remains P2-5 — enforcement *exists* now; it is fragile.)
- **RESOLVED — Duplicate navigation (Properties/Chats/Files top-level, Connections
  top-level).** At `c5e572c`, `apps/gateway/public/app.js:219-222` builds exactly one
  `['properties','Properties']` entry in every scope branch; Connections renders inside
  Settings (`connectionsSettingsSection`, `app.js:313`); legacy routes
  (`legacy-properties`, `agency-brand`) map onto the single properties page
  (`app.js:364`), preserving old links without restoring duplicate sections.
- **RESOLVED — No `crm-tools` package / CRM tool boundary.** `packages/crm-tools/`
  (`src/index.ts` 197 lines, `manifest.ts`, `confirmation-policy.ts`) is present at
  `c5e572c` and included in `npm run typecheck` (`package.json:21`). Note: its *bodies*
  were not deep-reviewed by any lens — presence is resolved, correctness is a gap.
- **RESOLVED (per dead-code lens recheck) — pre-merge dead-code items tied to the
  retired local property master.** The lens rechecked each `c60dd06` item against
  `c5e572c` and marked the master-related ones resolved; surviving P3s were reported as
  persisting with HEAD line numbers. The full itemised list sat in the unreadable
  handoff payload, so only the synthesis-reverified survivor (P3-1) is listed as a
  finding; the remainder are recorded as a gap, not silently dropped.

## Dropped claims (refuted during review — not findings)

- **Archived-property campaign creation** (early correctness candidate): dropped —
  current `currentProperty()`/CRM flow at `c5e572c` rejects archived properties
  (`estate-agents.ts:186-187`, `409`).
- **Facts key-order invalidation** (early correctness candidate): dropped — current
  flow does not invalidate on key ordering.
- **Duplicate reports** of the property-list, email, src–dist, god-module, and
  `Number()`-parsing issues across lenses: merged into P2-2, P3-2, P2-3, P2-4, and
  P2-1/P3-3 respectively (critic: double/triple-counting was the largest synthesis risk).
- **Pre-merge P1s restated as current findings:** any `c60dd06` P1 that depends on the
  local property master, missing guards, or duplicate navigation is *Resolved by merge*
  above, per the critic's re-inspection at `c5e572c`. No surviving P1 remains.

## Open questions / assumptions

1. **CRM update semantics (decides P0-1):** does the real `property.marketing.update`
   treat a present `facts: {}` as replace-with-empty, as merge, or as no-op? This repo's
   test double says replace. The CRM service is outside this repo and was not inspected.
   *Owner action: confirm against the CRM implementation or its contract tests.*
2. **Is `MAX_FILE_BYTES` guaranteed set and numeric in every deployed environment?**
   (`wrangler.jsonc`, `.wrangler.*.json`, `.dev.vars`.) If yes by construction, P2-1 is
   defence-in-depth; if any env can omit it, P2-1 is live. Not verified in this review.
3. **Can `property.marketing.list` accept type/category/status filters server-side?**
   P2-2's proper fix needs a CRM contract change; only `{query, after, limit}` exists
   in this repo's client (`crm-property-store.ts:67-70`).
4. **Is committed `dist/` currently byte-identical to a fresh build of `src/`?** (P2-3.)
   Requires running the package builds and diffing — not run.
5. **Which email path is canonical after `fd826ac` + the uncommitted patch files?**
   (P3-2.) Assumes the working-tree WIP is intentional and will land or be reverted whole.
6. **Assumption:** line numbers are as of `c5e572c` at synthesis time. The tree was
   edited concurrently throughout the review; re-anchor before acting on any line.

## Opportunities (not defects — tradeoffs stated)

- **OPP-1 — One typed `Env` parser module.** Replace every ad-hoc `Number(env.*)` /
  `|| fallback` with a single validated config object built at startup (extending
  `integerLimit`). *Tradeoff:* touches many call sites; do it incrementally behind the
  existing helper. Kills P2-1 and P3-3 as a class.
- **OPP-2 — Server-side property filtering + cursor pagination end-to-end.** Removes the
  2,000-row ceiling (P2-2) and cuts CRM chatter. *Tradeoff:* requires CRM contract work
  outside this repo and a UI pagination change; until then the lazy-page mitigation stands.
- **OPP-3 — Split `estate-agents.ts` / `workspace.ts` along route/job/storage seams**
  (P2-4), after P0-1's regression test exists. *Tradeoff:* large diff, short-term merge
  pain; pays back on every subsequent estate change.
- **OPP-4 — Type/ lint-harden `apps/gateway/public/`** (`@ts-check` + JSDoc, or a small
  TS/esbuild step reusing the existing build). *Tradeoff:* upfront annotation cost on
  ~10.9k lines; the `innerHTML` lint rule from P2-6 captures most safety value first.

## Checks run and gaps

### Checks actually run (with observed results — no pass is claimed without evidence)

| When / by whom | Command / probe | Observed result |
|---|---|---|
| Synthesis @c5e572c | `npm run check:tables` | Exit 0 — "Table declarations match the explicit-permission register." |
| Synthesis @c5e572c | `npm run check:ownership` | Exit 0 — "Property ownership inventory is consistent." |
| Synthesis @c5e572c | zod probe (repo zod 4.1.12, exact `propertyInput.partial().extend({revision,status})` shape): `parse({revision:2})` | Printed `{"facts":{},"revision":2}`, `'facts' in out === true` — P0-1 reproduced. |
| Synthesis @c5e572c | `grep`/`wc -l`/`git log`/`git ls-files`/`git check-ignore`/`git status` + body reads listed per finding | Line counts, call-site inventories, and HEAD identity (`c5e572c`) as cited. |
| Correctness lens (prior 5) | Two `node`/zod shell probes (partial+default; second mirrored the exact schema incl. status literal) | Both printed `facts:{}` injection — P0-1 reproduced pre-synthesis. |
| Critic (prior 7) | Independent zod repro, `check:tables`, `check:ownership`, greps; re-opened every P0/P1/P2 body at `c5e572c` | P0-1 confirmed; pre-merge P1s refuted at HEAD. |
| Tests/security lens (prior 2) @c60dd06 clean pre-merge tree | typecheck / test / build gate | Reported green **on the pre-merge tree only**. This is recorded intent for HEAD, not a HEAD result. |
| Tests/security lens (prior 2) | `git show`/`git ls-tree` on incoming side (`fd826ac`) | Verified CRM store, table/ownership registers+guards, compliant navigation with legacy-link mapping, schema without `estate_properties`. |

### Checks NOT run / gaps (each is an unresolved item)

1. **Full gate never run at HEAD:** `npm run check` (= `check:tables && check:ownership &&
   lint && typecheck && test && build`, `package.json:25`) was not executed against
   `c5e572c` by any reviewer. `lint`, `typecheck`, `test`, and `build` results at HEAD
   are unknown. Tests/build could not be run against the conflicted tree mid-review
   (modularity lens), and synthesis did not re-run them on the dirty post-merge tree.
2. **Merged CRM surface not deep-inspected:** bodies of `apps/gateway/src/crm-integration.ts`
   (701 lines), `apps/gateway/src/crm-draft-pdf.ts`, `crm-brochure-*.ts`,
   `packages/crm-tools/src/*`, and the merged-side tests (`tests/crm-integration.test.ts`,
   `tests/crm-property-store.test.ts`, `tests/crm-property-cutover.test.ts` beyond the
   `estate-agents.test.ts` fixture) were not opened by any lens, while all governance
   conclusions now depend on them (critic's largest completeness risk). Performance lens
   `complete=false` for exactly this reason: "the newly appeared CRM modules were not
   yet inspected."
3. **Real CRM service uninspectable:** `env.CRM` Fetcher target is outside this repo;
   P0-1's severity condition (open question 1) is unresolved.
4. **`dist/` freshness unverified:** no package rebuild/diff was run (P2-3).
5. **Deployment env values unverified:** `MAX_FILE_BYTES`/`MAX_RUN_SECONDS` presence in
   `wrangler.jsonc` / `.wrangler.*.json` / `.dev.vars` not checked (open question 2).
6. **No concrete XSS sink proven or excluded:** `public/*.js` escaping was sampled, not
   audited exhaustively (P2-6).
7. **Uncommitted WIP unreviewed:** `scripts/build.mjs` diff, `runtime/email-client-ui.mjs`,
   `runtime/patch-email-client.{mjs,d.mts}`, `tests/email-client-patch.test.ts`.

### Prior unresolved items — verbatim

The handoff's compact state carried `"unresolved":[]` at the envelope level, and every
full prior payload was retained unreadably. The verbatim gap strings delivered to
synthesis were:

- `result belongs to another parent Run or Workflow` — prior result 1 (architecture-map)
- `result belongs to another parent Run or Workflow` — prior result 5 (correctness)
- `result belongs to another parent Run or Workflow` — prior result 4 (modularity-competing)
- `result belongs to another parent Run or Workflow` — prior result 6 (dead-code)
- `result belongs to another parent Run or Workflow` — prior result 3 (performance)
- `result belongs to another parent Run or Workflow` — prior result 2 (tests-security-ownership)
- `result belongs to another parent Run or Workflow` — prior result 7 (critic)
- `architecture-map: large submission retained at prior result 1 in durable session storage / MSP subagent view; contents uninspected.`
- `correctness: large submission retained at prior result 5 in durable session storage / MSP subagent view; contents uninspected.`
- `modularity-competing: large submission retained at prior result 4 in durable session storage / MSP subagent view; contents uninspected.`
- `dead-code: large submission retained at prior result 6 in durable session storage / MSP subagent view; contents uninspected.`
- `performance: large submission retained at prior result 3 in durable session storage / MSP subagent view; contents uninspected.`
- `tests-security-ownership: large submission retained at prior result 2 in durable session storage / MSP subagent view; contents uninspected.`
- `critic: large submission retained at prior result 7 in durable session storage / MSP subagent view; contents uninspected.`

Per-lens caveats that function as unresolved items (verbatim from the compact notes):

- Architecture (1): "All other findings (src-vs-dist dual contracts, god modules in
  workspace.ts/estate-agents.ts/index.ts, ad-hoc Number() Env parsing with NaN fail-open
  in boundedBody, untyped public JS, regex-only guards) apply to both sides unless labelled."
- Correctness (5): "P0 evidence depends on CRM update semantics being 'present facts =
  replace', which is this repo's executable contract in tests/estate-agents.test.ts:39-40
  stub and matched pre-CRM local behaviour; the real CRM service (env.CRM fetcher) is
  outside this repo and could not be inspected."
- Modularity (4): "Tests/build could not be run against the conflicted tree." and
  "re-verify line numbers and guard after conflict resolution."
- Dead-code (6): "All other P3s persist at HEAD (line numbers at HEAD given where
  shifted)." — the itemised list itself was unreadable; see gap note in P3-1.
- Performance (3): "complete=false only because the newly appeared CRM modules were not
  yet inspected." and "numbers may drift again."
- Tests/security (2): gate greens were "observed on the clean pre-merge tree" only.
- Critic (7): "Largest completeness risk is not any single finding but (a) double/triple-
  counting duplicates across lenses and (b) the CRM modules + merged-side tests that no
  lens opened while all governance conclusions now depend on them."

**Unresolved count for the receipt:** 7 numbered gaps above + 14 verbatim handoff gap
strings + 7 lens caveats = **28 unresolved items**, all listed in this section.
No code was edited by any reviewer; the only file written is this review.
