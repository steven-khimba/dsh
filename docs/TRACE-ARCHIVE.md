# Private session trace archive

## Purpose and boundary

The trace archive preserves new hosted conversation activity for later evaluation
and carefully reviewed tuning datasets. The Workspace Durable Object remains the
live conversation owner. R2 contains an immutable, private derivative grouped by
session; collection does not approve an archive for training.

Capture begins at the first event after archive enablement. Existing event history
is not backfilled. A new provider request may legitimately contain earlier messages
when they were part of the context actually sent for that request. The archive
records that request as new activity and marks its capture boundary explicitly.

The archive includes ordered session events, exposed or provider-returned reasoning
blocks, unsuccessful attempts, tool calls and model-facing tool results. It also
records the final provider request after gateway configuration and CRM context have
been applied, with provider/model settings and terminal outcome. The capture path
uses an explicit structured-field allowlist and does not add authentication headers,
model API keys, cookies, OAuth credentials or connection secrets. This is boundary
redaction, not a plain-text secret scanner: a user can include sensitive text in a
message, file or tool result, and that model-visible content remains part of the
private trace. Opaque and summarised reasoning retain their provider type; the
archive does not present them as hidden chain of thought.

## Storage layout

Use the dedicated private `TRACE_ARCHIVE` R2 binding. Do not place trace data in the
`FILES` bucket or configure public access, a public bucket domain or browser CORS.
Production uses an R2 bucket created with the EU jurisdiction and a matching
`jurisdiction: "eu"` binding.

Objects are grouped by their source identities:

```text
traces/{organisation-id}/{workspace-id}/{session-id}/
  manifest.json
  chunks/{first-seq}-{last-seq}-{sha256}.jsonl.gz
  requests/{request-id}.jsonl.gz
  attachments/{sha256}
```

Each JSONL record has an archive schema version, stable source/correlation identity,
timestamp and payload. Chunk names are content-addressed and sequence-bounded so a
retry cannot create duplicate logical events. The manifest records the capture
boundary, completed objects, final sequence, checksums and any explicit gaps.
Referenced attachments are copied only from the exact bytes available to the run;
otherwise the manifest retains the digest and source identity with
`available: false` and `unavailableReason: "source_missing"` rather than
substituting a newer file. Successfully copied references carry `available: true`
and their archive object key.

Attachment references retain each immutable artifact identity and filename even
when several sources share a digest. The byte object remains digest-addressed
and shared. A per-session attachment cursor uses the existing archive state in
Durable Object key-value storage. Drains scan only new events in bounded pages
and advance that cursor after all matching sources are recorded. An interrupted
copy retries that range; caught-up sessions do not rescan their earlier history
or fetch completed attachment references again.

R2 objects cannot be appended. The archive therefore writes independent gzip
chunks at a turn boundary, after roughly 30 seconds of pending activity, or near
1 MiB of uncompressed JSONL. A single event is never split between chunks. Chunks
remain canonical even when a combined session download is generated.

## Durability and failure handling

Committed session events are the event outbox. Archive cursors, request snapshots,
retry state and deletion tombstones use the Workspace Durable Object's existing
storage; the archive adds no database table. A final provider request is stored
durably before dispatch. Pending records are bounded and split below Durable Object
value limits.

The Worker uploads gzip bytes, publishes the manifest, and only then advances the
local cursor. On restart it reconciles the cursor against the local event log.
Transient R2 failures use bounded exponential retry and do not block ordinary chat
until pending archive content reaches 64 MiB for that workspace. At that boundary,
new model dispatch pauses while completed work, cancellation and deletion remain
available. Prompt acknowledgement continues to mean local conversation durability;
archive status separately reports whether R2 has caught up.

Drain failures are isolated by session. A failed session is retried without making
an unrelated, fully caught-up session export unavailable. Deletion retries are also
independent of active session exports.

Model admission reads only each session's validated archive boundary; it does not
scan that session's pending request metadata. If one boundary is corrupt, admission
continues but conservatively counts every local event byte for that session. The
workspace-wide pending-byte counter remains a separate fail-closed capacity gate:
an unreadable or invalid global counter stops dispatch rather than being treated as
zero.

An interrupted model stream is recorded as interrupted. Response fragments that
never reached durable runtime storage cannot be reconstructed and must not be
marked complete.

## Access, deletion and operation

Archive status and download use the existing signed-in private workspace boundary.
Organisation membership alone does not grant access to another member's session.
A session export streams the committed records as gzip JSONL with correlation data
and attachment references. Export reports that the archive is pending when the
requested boundary has not reached R2.

Conversation deletion fences new uploads, writes a durable tombstone, removes the
session prefix and local pending state, and only then succeeds. Workspace deletion
does the same for every trace prefix. Retried uploads must check the tombstone so
they cannot recreate deleted content. Any later curated dataset must retain source
session references and participate in the same erasure path.

After the R2 prefix is removed, local pending records, the workspace pending-byte
counter, the per-session pending-byte state and the purged tombstone are committed
in one Durable Object storage transaction. A restart before that commit therefore
retries from intact local accounting instead of stranding backlog bytes.

Monitor pending bytes, oldest pending age, upload failures, interrupted requests
and incomplete deletions using metadata-only logs. Logs must not contain prompts,
responses, tool results or attachment content.

## Configuration

Local development binds `TRACE_ARCHIVE` to `dsh-office-traces-local`. For staging
and production, first create a separate private bucket in the intended account:

```sh
node scripts/run.mjs wrangler r2 bucket create dsh-office-traces-staging --jurisdiction eu
```

Set these fields in the ignored `deployment.<environment>.json` file:

```json
{
  "traceBucketName": "dsh-office-traces-staging",
  "traceBucketJurisdiction": "eu"
}
```

The deployment generator includes the binding only when `traceBucketName` is set.
An empty value keeps remote collection disabled while code and configuration are
prepared. Provision and validate distinct staging and production buckets; do not
reuse the file bucket or a bucket from another environment.
