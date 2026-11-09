# Estate agents plugin

The estate agents plugin adds shared agency properties and versioned marketing campaigns. It is enabled per organisation; private Office conversations and files remain private.

## Agency workflow

1. An owner/admin enables the plugin in Properties.
2. Upload the agency's existing logo, brochures, style guidelines and fonts under Agency brand. The agent proposes a versioned design specification, including observed and proposed rules, conflicts and missing assets.
3. Review the specification and rendered samples. Only an owner/admin can activate a brand version. Later uploads create a proposal rather than replacing the active brand.
4. Create a sale or letting, upload source documents and original property photos, review extracted facts and confirm them.
5. Generate and review a campaign. Any active member can approve a version. Download its PDF, Word and image files for manual publication.

A campaign records its property revision, brand version and approver. Editing inputs does not rewrite historical exports. Missing required information or blocking rendering issues prevent final approval.

If a layout or contrast check blocks rendering, generated copy remains an editable draft. Saving it creates a new version using the current confirmed property facts and active brand, including after an administrator activates a corrected brand specification. Existing versions remain unchanged.

## Architecture

- `@dsh-office/estate-agents` registers native navigation through supported UI slots.
- `/api/estate-agents` authenticates active organisation membership for every operation. Shared records are in D1; assets and exports are in R2 under organisation-owned keys.
- `EstateJob` persists jobs and alarm-based recovery. Each job uses an immutable snapshot and a separate `EstateContainer`, without the user's private workspace mount.
- Containers can reach only the internal model broker. Provider keys remain in Worker secrets. The broker rechecks the job, active membership and feature status and consumes the organisation model quota for every model request.
- DeepSeek handles copy; `ESTATE_VISION_MODEL` defaults to `google/gemini-2.5-flash` through OpenRouter for visual inspection. Property claims must come from confirmed facts, not image interpretation or web search.
- Declarative, validated specifications drive deterministic document and graphics rendering. Model-generated code is never executed.

## Rollout

Run `npm run check` and `npm run test:estate-runtime` before deployment. The runtime qualification command needs the pinned Python dependencies and fonts from the runtime image. Run it inside that image when the host does not have them. It exercises actual HTTP jobs against a local mock model broker, generates the complete file pack, and checks malformed inputs, cancellation and provider failures. The fresh D1 schema includes the estate tables. The Worker declares the SQLite Durable Objects for the `ESTATE_JOBS` and `ESTATE_CONTAINERS` bindings. The estate container uses the Office image with `OFFICE_RUNTIME_MODE=estate`.

The estate container capacity defaults to three instances and can be changed with `estateMaxInstances` in deployment settings. Enabling the plugin requires both a configured copy model and an OpenRouter key for visual analysis. The enable endpoint reports missing setup without enabling the agency.

Individual uploads retain the Office upload limit. A single property job accepts at most 20 MiB of selected source assets and produces at most 20 MiB of outputs; oversized jobs fail with an actionable error before processing. Optimise photographs and choose the relevant source files for each job.

Keep the plugin disabled for other organisations during the pilot. Test both a sale and a letting with real agency assets and inspect actual downloaded files before enabling more organisations. Disabling the plugin preserves its saved data.

Worker deployment completion does not establish that the container image rollout has finished. Confirm the estate application's target image is current and its active rollout has cleared before running production acceptance jobs. Estate-only releases can pin the existing Workspace image to avoid restarting private Office workspaces.

BER templates use the official SEAI artwork and distinguish certificates issued before 24 May 2026 from the simplified scale introduced on that date. Source: https://www.seai.ie/ber/ber-advertising . Advertising checks are a preparation aid; property facts and final outputs require human review.
