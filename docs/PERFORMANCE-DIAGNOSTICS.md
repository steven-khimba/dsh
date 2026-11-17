# Performance diagnostics

DSH records volatile browser timings for account navigation. It does not send or
persist them. Request labels use fixed endpoint families and omit organisation,
record and query values.

In the signed-in workspace's browser console, read the latest measure for each
stage with:

```js
performance.getEntriesByType('measure')
  .filter(entry => entry.name.startsWith('dsh:'))
  .map(entry => ({ name: entry.name, ms: Math.round(entry.duration), detail: entry.detail }))
```

The workspace shell exposes:

- `dsh:account-frame-load:<section>`: mounting the retained account iframe to
  its document load event. `detail.preloaded` distinguishes hover/focus preload
  from a cold selection.
- `dsh:panel-selection-shell-ready:<section>`: selecting the tab to the first frame
  in which its committed account shell is available. For an already retained or
  preloaded panel this measures the actual foreground selection, not its earlier
  background load.
- `dsh:account-shell-ready:<section>`: account module evaluation through
  profile bootstrap to the first committed signed-in shell. A lazy feature may
  still be showing its Suspense fallback at this point.
- `dsh:account-feature-module:<section>`: lazy feature-module loading.
- `dsh:account-request:<endpoint-family>`: fetch, response-body and JSON parsing.

For an end-to-end panel check, clear existing measures, select one panel, then read
`panel-selection-shell-ready`, `feature-module` and the panel's initial request
timings. Inspect when the actual results appear as well: request completion and
shell-ready do not measure the final data render. To isolate
a cold load, reload the workspace and select without hovering first; compare its
frame-load and account-shell-ready values too. Repeat at least five times and report the
individual runs as well as the median; a single run is diagnostic evidence, not a
benchmark.

The current account iframe also keeps its last 200 samples in
`window.__DSH_PERFORMANCE__`. That buffer is replaced on every sample and is lost
when the document closes.

In the browser Network panel, inspect the `Server-Timing` response header for
`/office-panel`, `/api/me`, `/api/today` and `/api/crm/operations/*`. CRM operation
timings distinguish gateway authentication and its attempt count from the CRM
service-binding call. When the updated CRM service is present, its service routing,
Durable Object authorisation, retry attempts and operation timings are also
included. Concurrent stages overlap and must not be added together to calculate
total time. Headers are attached to
successful instrumented responses; failures may not contain them.
