# Adversarial review, 13 November 2026

## Scope and stopping point

Repository-wide local review of the current working tree, including substantial
pre-existing uncommitted work. Existing changes were preserved. Five delegated
reviewers covered gateway/provider boundaries, CRM and estate workflows,
frontend navigation and state, hosted runtime durability, and workspace/trace
storage. Cross-review challenged the resulting fixes independently.

The user requested: "finish up after the next fix". The last parent fix removes
header-bearing trace state after deletion, retaining only the recreation
tombstone. Work stopped after the current repairs and verification; no new review
round was started. This is **not a clean-review completion**: the unresolved
attachment race below remains. No deployment or external database change was
performed and no table was created.

## Confirmed findings repaired

| Area | Evidence and repair | Regression coverage |
| --- | --- | --- |
| Model dispatch | A request paused during trace capture still dispatched after runtime shutdown. Recheck current runtime/membership authority immediately before provider I/O, after registering cancellation. | Stopped, replaced and revoked runtimes never call the provider. |
| Conversation persistence | An append paused during trace preparation could commit after its epoch was fenced. Recheck the epoch and binding gate before synchronous append. | Stopped runtime returns 403 without advancing history. |
| Office provider calls | A stale runtime could exercise a provider grant; OneDrive binary redirects could perform a second fetch after revocation. Check authority before grant use and before every permitted binary redirect. | Stale initial requests and revocation during Graph's redirect response. |
| Provider response limits | OAuth refresh and estate model responses were parsed without body limits. Bound refresh responses at 1 MiB and estate responses at 4 MiB before parsing. | Oversized/chunked response fixtures. |
| CRM credential endpoints | Private provider-access and provider-validation bodies were unbounded. Limit each to 16 KiB before JSON parsing. | Oversized requests to both endpoints. |
| Hostile nested data | Recursive Gmail MIME traversal and draft JSON validation could exhaust the stack. Use bounded iterative traversal. | Deep MIME and draft payloads. |
| Streaming limits | A complete oversized SSE frame could evade the partial-frame limit, and many small frames could grow block-index sets without bound. Enforce complete-frame and 10,000-distinct-block limits. | Oversized delimited frame and 10,001 small block starts. |
| Invalid URL encoding | Malformed encoded upload names and binding session IDs produced server errors. Return 400. | Malformed upload encoding and existing routing tests. |
| File durability | Background saves trusted any successful acknowledgement and reopened paths after checking them. Capture a contained, stable file descriptor snapshot, bound the read to the validated size plus one sentinel byte, and validate the returned immutable identity, bytes, digest, MIME type and version. | Root containment, mismatched acknowledgement retry, growth-during-read rejection and production-shaped presentation fixtures. |
| People edits and searches | Failed follow-up reads could discard the editor yet leave stale data, access loss retained cached records, and late/out-of-order responses could change the current route or overwrite newer detail/search results. Preserve committed mutation results on transient failure, clear data on access loss, and guard async work by route/editor/request generation. | Browser cases for transient failure, revocation, navigation during save, out-of-order detail and party search. |
| Metadata quota | Prompt receipts and unit descriptors bypassed the advertised workspace metadata limit. Meter receipt and descriptor changes transactionally, bound counts/shapes, reconcile existing rows, and preserve deletion/release for over-limit legacy stores. | Exact deltas, retries, rollback, legacy baselines, count limits and incremental cleanup. |
| Trace provenance | Digest-only attachment references overwrote distinct artifact identities. Retain artifact ID and filename per reference while sharing the digest-addressed byte object. | Identical bytes from distinct sources and a missing source. |
| Trace drain cost | Every session scanned its log separately for every attachment. Scan event ranges in bounded pages, index attachments by digest, and skip completed references. | Instrumented query counts, caught-up sessions and partial-copy retry. The incremental cursor has the unresolved race below. |
| Trace deletion | Completed erasure retained the session header in local archive state. Delete that state atomically with backlog release and retain only the tombstone; remove legacy already-purged state during deletion maintenance. | State/header absent after deletion, legacy cleanup, restart-safe accounting and recreation fence. |

## Unresolved findings and constraints

1. **Attachment publication race, actionable.** `Workspace.drainTraceArchive`
   snapshots ready artifacts before scanning sessions. An event can reference a
   digest whose artifact is still pending or becomes ready after that snapshot.
   Advancing `attachmentsThrough` can then permanently skip the source. A follow-up
   must make cursor advancement conditional on resolving actual attachment
   references, or retain/retry unresolved references without treating arbitrary
   free-text hashes as attachments. Stopped at the user's requested boundary.
2. **Metadata cold-start cost.** `WorkspaceStore` reconciles all metered rows on
   every construction. Accounting is correct, but near-limit stores incur a full
   scan on cold start. A version marker on the existing quota row can make the
   reconciliation a one-time upgrade. No scale timing was measured.
3. **Campaign schema release prerequisite.** Databases retaining
   `UNIQUE(property_id, version)` reject legitimate cross-agency campaigns using
   the same property ID/version. Current code/schema require
   `UNIQUE(organisation_id, property_id, version)`. The actual endpoint regression
   passes against the new schema; replay against the old constraint fails.
   Existing-schema deployment preflight rejects the obsolete definition. No
   migration or target database change was attempted.
4. **Final full-check failures.** The final run passed 997 tests and failed two
   `tests/layout-patch.test.ts` cases with "Harness main panel changed. Review
   the retained Office panel patch." The newly changed retained-panel hook in
   `runtime/patch-client-layout.mjs` rejects the existing layout-only fixtures.
   The panel-retention work was preserved. No further fix was attempted after
   the user's stop instruction.

### Prepared migration proposal, not approved

If an affected database must be migrated, the proposed temporary table is
`estate_campaigns_rebuild`, owned by DSH Marketing, solely to rebuild the existing
campaign table with the corrected uniqueness constraint. SQLite's original
automatic unique index cannot be dropped independently; an added index cannot
remove the obsolete restriction. Preserve every campaign ID, column, check and
foreign key, campaign file/approval relationships, and job/history references.
R2 objects remain untouched. The helper exists only during the controlled rebuild
and is renamed to `estate_campaigns`; no second master is retained.

Before execution: obtain explicit approval for that exact helper name/purpose,
record it in `TABLE-APPROVALS.md`, rehearse against the target D1 version, stop
HTTP/scheduled writes, require no active/retryable estate jobs, take a recoverable
backup, verify copied row/ID sets, replace atomically, and check integrity,
relationships and normal schema preflight. This proposal does not authorise a
table or a deployment.

## Verification

- Final `npm run check`: table and ownership guards, JS/Python lint and all
  TypeScript checks passed; Vitest passed **997/999 tests across 104 files**.
  The two layout-patch failures stopped the pipeline before build/dist.
  An earlier full check passed its build, Worker dry run and distribution audit
  before subsequent repairs and concurrent panel changes.
- Final parent workspace/trace/store run: **114 tests passed**.
- Final People browser run: **12 tests passed**; the earlier broader frontend
  browser run passed **63 tests** before the final People repair.
- Native session recovery verifier passed earlier, including interrupted-stream
  retry, steering, shutdown, detached jobs and lease retry. Its final rerun after
  the isolated bounded file-read change timed out waiting for the detached job's
  owning turn to start. The cause of that final timeout remains unverified; no
  additional investigation was started after the stop instruction.
- Final file/presentation regression run: **17 tests passed**; full typecheck and
  focused ESLint passed after the bounded-read repair.
- Renderer: **24/24 tests passed** in the existing Linux/amd64 runtime image with
  pinned dependencies. The unqualified macOS WeasyPrint 66 environment failed
  three appearance/compaction assertions; the pinned production stack passed the
  same unchanged renderer tests.
- Table permission and data ownership guards were retained. No approval entries
  were manufactured and no new tables were introduced.
