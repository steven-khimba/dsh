# Production screen audit — 12 November 2026

The signed-in Codex browser exercised the screens available to the current
catalogue-demo agency and its private workspace. Existing agency records and
messages were preserved. An empty audit email draft and an unsaved task draft
were created through their normal UI and removed/discarded; no email was sent
and no scheduled task was activated.

## Browser coverage

| Screen | Controls exercised | Observation |
| --- | --- | --- |
| Today | Root and account entry, agency attention links, private history, scheduled work | Loaded agency work and private history. |
| Properties | Search, next/previous pages, card/detail navigation, legacy marketing route, empty create validation/cancel | Catalogue pages and filtered result loaded; property details rendered. |
| Property detail | Edit-details open/cancel, photo controls, PDF panel and draft preview | Draft PDF opened in the browser as a ten-page document; this is not a page-by-page PDF fidelity audit. Desktop header alignment needed correction. |
| People | People/Organisations/Groups tabs, create forms, required-name validation, repeatable email field, cancel | Forms worked; inactive tabs needed visual distinction and the 320px tab strip clipped Groups. No existing People records were available for a live detail/merge/privacy audit. |
| Email | Private-workspace launch, inbox, reading a message, search submission/results, compose, empty-message review validation, draft cleanup | Functional; mobile leading gutter was wider than trailing gutter. |
| Scheduled tasks | Status filters, ended task details, Rules/Records, new-task fields, recurrence, review summary, discard | Functional; mobile text controls needed larger touch targets. |
| Settings | Account-menu navigation, brochure-style disclosure, current values/logo preview, office-logo dialog/cancel, agency-brand navigation | Branding form alignment was inconsistent; office-logo file input was hidden by a generic file-input rule. |
| Agency brand | Source upload affordance/type selector, access disclosure | Setup rendered. Upload/activation/disable actions were not submitted. |
| Native chat | New chat, starter prompt, editable unsent draft and cleanup, desktop/mobile layout | Restored Property pane could cover an unbound chat with an empty panel. |

Core account screens were measured at 1440, 768, 390 and 320 CSS pixels;
`documentElement.scrollWidth` matched the viewport at each size. Screenshots
and measurements are in ignored `output/screen-audit-2026-11-12/`.
Settings, property forms, Email, schedule editors and chat were visually
inspected at desktop/mobile sizes as described above.

## Corrections under verification

- Top-align the property title and price/actions at desktop widths.
- Give branding fields a consistent grid and visible 44px file controls.
- Distinguish selected People tabs and fit all labels at 320px without tiny type.
- Equalise mobile Email gutters and increase Email/schedule input heights.
- Distinguish authoritative unbound-chat responses from valid property bindings;
  prevent an empty restored Property pane from hiding the conversation, while
  retaining layouts on transient errors.

## Limits

Full-CRM work, offers, transactions and instruction-specific live workflows are
not available at this agency's current release scope. Provider consent, sending
email, team invitation, security-link generation, destructive actions and actual
record edits were not submitted during this visual audit. Those actions cannot
be represented as successful end-to-end production checks. This audit does not
claim that every possible data, permission, provider or empty/error state has
been proven pixel-identical.
