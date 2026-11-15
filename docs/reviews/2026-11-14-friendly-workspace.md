# Friendly workspace design pass

## Intended result

Today should feel like a personal home screen. The rest of the app should use content, photography, typography and space rather than nested cards to organise work. Keep explicit editing, approvals, permissions, CRM ownership and private draft recovery.

## Changes to assess

- Today: profile-name greeting with a neutral fallback; local date and agency context; three property-first next steps with an accessible expansion control; three recent conversations/drafts with expansion; readable local recent dates; a quiet schedule section; no enclosing cards or zero-count badges.
- Today resilience: independent section errors, retained cache scoping, refresh while reading an expanded list, and same-section keyboard focus fallback when refreshed content removes a focused control.
- Properties and marketing: open facts and gallery, compact photo/address summary, less dominant internal metadata; plain stage navigation and next-step copy; output preview ahead of administration; one primary campaign action and no mobile form overlay.
- People and Settings: relationship and recent context ahead of provenance; quiet record maintenance; open settings groups. No portraits or avatar placeholders.
- Email, Calendar and Files: keep functional panes/grids while removing enclosing card decoration; contextual empty states and readable rows.
- Native shell and schedules: quieter global New chat, explicit local creation action, flat task rows and plain-language setup. Preserve the Safari shell anchoring fix.

## Verification

- Today render/behaviour checks: 390/430/320/768/1024/1440, light/dark, three-to-full expansion for priorities and recent work, partial recent-work failure, and keyboard refresh across six-to-three items.
- First full repository check passed: 121 test files, 1198 tests, lint/typechecks/build/distribution checks.
- Broad browser run: 394/396 passed. Two failures were the same Calendar test's daytime assumption near midnight. Its clock was pinned to midday; the two main-suite failures reran green, and all 21 all-day cases passed across Chromium, WebKit and iPhone.
- Assembled agency workspace: passed against the new schedule labels, including creation, editing, local execution, records and deletion. No page errors or unexpected failed responses.
- Assembled WebKit mobile shell: passed at 390/430 widths and 667/740/844 heights, including header hit-testing and exactly one selected navigation destination.
- Final independent source review: no further actionable findings after fixing Agency Brand DOM order, Today polling while expanded, and focus fallback on refreshed removal.
- Stable Today previews: `.data/friendly-design-review/today-mobile.png` and `today-desktop.png`.
- Final `npm run check` passed after the final focus/DOM-order/verifier edits: ownership guards, lint, all typechecks, 1,199 tests, build and distribution checks.
- Screenshots are local mocked render evidence. They are not physical-iPhone or provider delivery/publishing qualification.

## Delivery state

Implemented and verified locally. This design pass has not been committed or deployed; the existing production release remains separate. Concurrent document-preview changes were preserved.
