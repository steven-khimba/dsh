# Frontend implementation rules

Read `docs/FRONTEND-ARCHITECTURE.md`, `docs/FRONTEND-PARITY.md` and
`docs/DATA-OWNERSHIP.md` before changing this package.

- Find the existing feature and data owner before adding behaviour. Implement
  only a capability in the parity contract; installed backend functionality is
  not permission to expose it.
- Keep one implementation. Complete a feature slice and remove its superseded
  DSH presentation in the same change; do not add a parallel fallback.
- Keep entry points, features, shared UI and adapters within the dependency
  direction in the architecture contract. External effects belong in adapters.
- Preserve native Harness chat and its controllers. The schedule main view uses
  the injected native schedule manager; do not create a second catalogue or
  subscribe to schedule remotes independently.
- The workspace bundle uses Harness React. Do not bundle React, the account
  router or a generic cross-frame RPC client into it.
- Treat identity, organisation, revision, idempotency, approval and private-draft
  boundaries as product behaviour. Cover them with meaningful tests when touched.
- Capture the form element and submitted input values before awaiting a React
  event handler. Do not read `event.currentTarget` after an await: React clears
  it after synchronous dispatch, including when the mutation itself succeeds.
- Justify every runtime dependency and every newly permitted browser operation.
  Update the architecture/parity contract and its enforcement test when a real
  boundary changes.
- Do not weaken a check, add an exception, refresh an allowlist or edit an
  ownership inventory merely to make a build pass.
