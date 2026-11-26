# Reagent iPhone acceptance

The [native iOS specification](codex://threads/01a1ea5d-b175-76d0-a93d-93ace1e2ae03)
sets the target. A feature is accepted after an authorised user can complete
the equivalent web and iPhone workflow against the same backend, including
permission changes, conflicts and recovery. A gateway or Swift compile result
alone is implementation evidence.

| Surface | Implementation evidence | Acceptance still required |
| --- | --- | --- |
| Entry and account | Google OAuth/PKCE, Google invitations, device refresh/revocation and native account picker | Physical OAuth return, invited Google sign-in, actual account deletion, signed-in recovery through reinstall and access changes |
| Live voice | Chat voice entry, current AI disclosure and microphone permission, two-way audio with interruption, and reviewable workflow handoffs through the shared private workspace voice session. Audio stops on app backgrounding, and the workspace can finish accepted work. | Physical iPhone microphone, speaker and Bluetooth acceptance with the enabled pilot workspace, including interruption and backgrounding |
| Today | Native attention, continued work, drafts and schedule summaries from the shared owner. Attention links open the CRM property detail when Properties is available. Recent file links revalidate the exact workspace file through its owner and use protected previews. | Remaining contextual actions, matching permissions and actual data on iPhone |
| Work and chat | New conversation, directory and resume, typed durable history, AI disclosure and consent, native text composer with ordinary and steering delivery and exact journalled retries, a pending queue with revision-checked editing, removal and steering, and native SSE consumption for snapshots, durable updates and transient assistant text. Stop response targets the exact live turn through the web runtime command and retains queued prompts. Rename uses the shared title service and verifies the original history revision. Fork copies history through the latest completed turn and keeps the original. Confirmed deletion uses the same owner as the web app. Creation, rename, fork and deletion retain the exact request for recovery across launches. The owner rejects late draft saves for deleted conversations, and the browser clears its local copy when the owner confirms deletion. Verified result rows offer native media or converted Office previews and Save to Files for the exact original. | Signed-in iPhone stream, lifecycle, stop, queue, steering and result acceptance, attachment upload and viewing, remaining rich content, timed questions and approvals, contextual property launch and device acceptance of To-Do launch |
| To-Do | Shared board/list preferences, filters, archive browsing, revision edits, archive/restore and confirmed permanent deletion. Native board drag-and-drop and accessible move controls use the shared board order. Linked property, contact, synthetic calendar, conversation message, shared email, private file, CRM document, task and enquiry sources are revalidated and opened through their owners. Starting Work from a To-Do creates the real private conversation and task link atomically, with an explicitly selected CRM property where available. Its verified context opens in an editable, encrypted draft and the user chooses when to send it. Existing linked Work conversations open after the owner verifies the task revision and workspace. Recent assistant changes link back to the source conversation and can be undone through the owner's exact receipt and revision check. Work messages can be captured as tasks with an exact, owner-validated source. Campaign references are labelled for Reagent web. Encrypted recovery retains exact requests for unconfirmed changes, capture, undo and launch. | Signed-in iPhone board, message capture, contextual launch, assistant undo and cross-device acceptance, plus other contextual capture surfaces |
| Properties | CRM catalogue and property detail reads, cover photos in the list, and a swipeable detail gallery with full-screen viewing | Device acceptance of photo display, photo management, create and edit, property/instruction work and relationships, documents and history, approved archive and property-linked chat |
| People and Staff | Person, organisation, group, contact and staff reads | Record edits, relationships, activity/history, merge, archive and privacy operations |
| Calendar | Shared synthetic day/week/month calendar, source filters, agenda and revisioned changes. Local model tests cover all-day events, exclusive end dates and daylight-saving boundaries. | iPhone acceptance for date and time-zone handling, plus the separate CRM viewing and provider confirmation workflow |
| Files and deliverables | Private file owner listing, revision-bound downloads, native media/PDF and rendered Office previews, protected temporary files, and export from verified conversation results. Preview page and status requests revalidate the result owner without rereading the whole original. | Device acceptance, CRM and conversation attachment contexts, sandboxed interactive HTML and rich preview parity |
| Email | Microsoft shared-folder read API, owner mailbox directory and native shared-mail list/reader | Owner mailbox settings, hosted inbox, draft/search/send/attachment and scheduled-mail lifecycle |
| Scheduled tasks | Today summary from the existing schedule owner | Catalogue, destinations, editing, execution/receipt recovery, pause/resume and history |
| Settings | Native appearance selection, device list and revoke controls, and gateway account-deletion eligibility and owner-transfer checks | Connections, team, audit, agency settings, actual account deletion and workspace maintenance |

## Web-only features

Marketing, including materials, campaigns, brochures, approvals, social video
and agency branding, and Website administration, including Pages, News,
publishing, routing and submissions, are available through Reagent web. They are
outside iPhone parity and TestFlight acceptance.

## Release evidence

- [ ] Gateway checks on the release revision and shared-workflow smoke tests.
- [ ] Workspace runtimes have the native prompt admission bridge before enabling the Worker guard and distributing the matching iPhone build.
- [ ] D1 upgrade rehearsal preserves browser sessions, Google identities and references. D1 production recovery bookmark retained before applying the upgrade.
- [ ] Swift unit and UI tests run under Xcode 26.6 with an iOS 26.5 simulator runtime.
- [ ] Physical small and large iPhone acceptance across the feature matrix, including light/dark, VoiceOver, Dynamic Type, keyboard and safe areas.
- [ ] Matching web and iPhone screenshots using the same synthetic records.
- [ ] App registration, provisioning, Associated Domains, provider configuration, privacy disclosures and reviewer access verified for the intended pilot.
- [ ] Signed archive processed and installable for the intended TestFlight group. Verify sign-in and representative shared work on the installed build.

See [the iPhone project](../apps/ios/README.md) for local build commands and release configuration.
