# Navigation and fetching review — 13 November 2026

## Scope and method

Reviewed the navigation/performance release `7eec8b0` against `0ad7b71`, its
reachable frontend, native Harness, gateway and owning-service contracts, and
the corrections produced by this review. This was a scoped review of those
changes and integrations, not a claim to have audited every repository feature.

Three broad review rounds used independent reviewers for the shell, Properties,
People/Calendar and the resulting implementation. A separate sceptical post-fix
pass rechecked the original scope. Candidates were independently validated
before fixing; passing tests alone did not close a round.

The production baseline changed concurrently to shared-domain release `5ca5fbf`
(Worker `9357e3f5-3cf5-446a-a529-39a210533f53`). Its three commits are direct
descendants of `7eec8b0` and were incorporated without conflict. The final
integration review also covered that routing delta and its corrections.
Unrelated changes in the original checkout were excluded.

## Confirmed findings and corrections

| Area | Confirmed problem | Resulting behaviour |
| --- | --- | --- |
| Catalogue permissions | Generic instruction hydration was forbidden for `catalogue_demo`, hiding edit/brochure controls. | Catalogue-safe controls use the authorised bounded projection and existing server CAS checks. Full-CRM actions still require exact instruction/property/revision/client/representative validation. |
| Authority boundaries | Definitive profile failures, capability changes or directory access denial could leave old views or completed prefetches usable. | Definitive access loss suspends or clears the affected view and cached authority. Capability changes remount the relevant resources. Ordinary transient failures do not force every tab change to wait for a network request. |
| Organisation changes | A successful organisation POST followed by a failed profile refresh could reactivate the old client/UI. | Committed switches keep old controls hidden/inert; retry refreshes the profile without repeating the POST. |
| Hidden navigation | Queued iframe actions and delayed task/chat completion could replace a later panel selection. | Active-source, request, activity-generation and destination fences protect navigation. Completed verified chats remain available through an explicit Open chat action. Server work is not automatically repeated. |
| Native dialogs | Owned Email dialogs and three native body-portalled dialogs could retain modal/focus ownership after their panel/tab was hidden. | Presentation follows the owning panel/tab; forms, selections, pending requests and completed outcomes remain retained. |
| People workflows | Collapsing lazy sections discarded live mutation state; privacy refresh discarded receipts; failed follow-up reads could leave indefinite loading. | Sections mount lazily once and retain their workflows. Scoped privacy outcomes survive redaction/404 without restoring personal data. Failed post-save reads offer a record retry with identity/revision checks. |
| Read recovery | Retained Email, Calendar, Settings, People and property views could remain stuck after transient bootstrap/read failures. | Explicit retries recover the failed section independently, preserve drafts and distinguish unknown data from an empty/disconnected result. Calendar mutation access loss clears stale events/editor state and revalidates permissions before recovery. |
| Pagination and snapshots | Interrupted People pagination could remain loading; retries could use the next cursor instead of the failed cursor; Drafts could restore a deleted item. | Interrupted pagination resumes from its retained cursor. First-page retries replace results and pagination retries append the exact failed page. Returning to Drafts reads a current list. |
| Background cost | Focus anywhere froze all Today refreshes; every retained account panel subscribed to/sorted native session history. | One active-only Today timer refreshes unfocused sections independently. Native session-list work occurs only for the visible Properties link chooser that needs it. |
| Shared-domain entry | Legacy UI links stopped at an unauthorised second hop; missing/expired grants could replace a saved screen with a default intent. | Recognised legacy UI links and ungranted saved-screen requests enter the validated account handoff. Canonical destinations survive. Legacy APIs/assets and cross-site RPC remain closed; screenless root retains direct warm startup. |
| Shared account links and uploads | Files upload was forwarded to the native runtime; invitation and Estate action links still targeted the native root. | Upload reaches its existing account owner with account authentication. Shared invitation and Properties action links enter through `/account`, while subdomain links retain their existing behaviour. |

CRM remains the sole property/People authority. No table, alternate editable
master, new top-level section or runtime dependency was added. Native Harness
continues owning chat, sessions and the schedule catalogue. Prefetch remains
bounded and short-lived; this review makes no measured latency claim.

## Verification and limits

- Final `npm run check`: **910 tests in 102 files passed**, including ownership
  and table guards, lint, TypeScript, build and distribution checks.
- Chromium and WebKit: **232 browser cases passed** on the final frontend/native
  source, including failure/recovery, stale responses, access loss, capability
  changes, retained inputs, modal ownership and interrupted pagination.
- Native behavioural VM tests execute the actual transpiled components and
  handlers, covering hidden actions, subscriptions, selection generations,
  iframe capability keys and all retained portal owners.
- Gateway/workspace/deployment integration: **117 targeted tests passed** for
  followed redirect chains, absent/expired grants and exact launch intents.
  The final independent gateway/Estates follow-up passed **49 tests**, including
  account upload ownership and generated invitation/action links. These checks
  are included in the final suite.

New fixtures use explicit dependency-recovery phases rather than assuming one
development Strict Mode request. Hidden modal assertions inspect actual DOM
state, and locators distinguish summaries/tooltips from actionable controls.

Reviewers did not exercise live CRM/auth mutations or modify production data.
The separate native attachment fixture remains blocked by its pre-existing
upload failure, previously reproduced on the baseline implementation; it is not
reported as passing. Unsupported speculative cache-key/overlap and warming-cost
claims were not promoted to confirmed defects.

The final independent integration pass found no remaining actionable finding
after inspecting the complete account/native route inventory and the resulting
fixes.

A clean final review is evidence for this scope and these scenarios, not proof
that the application has no defects. Production rollout and signed-in
verification are recorded separately in the release receipt.
