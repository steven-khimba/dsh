# CRM brochure job durability and storage

CRM brochure renders use the existing `EstateJob` Durable Object namespace. The
private CRM entrypoint writes the existing agency-scoped reservation and source
rows, then enqueues `enqueueCrm(agencyId, jobId)`. Request `waitUntil` covers only
that short enqueue RPC; the Durable Object alarm owns the container render. An
alarm re-arms retryable work with backoff, waits for a live running claim to
become stale before reclaiming it, and stops after three attempts.

Every source and output key is recorded in the existing brochure rows before
its R2 write. Source preparation uses `running` with zero attempts and cannot be
returned as accepted until every planned object passes length and digest checks.
Output retries delete the exact tracked job output prefix before rendering
again. A hard termination can therefore leave a missing or partial object, but
cannot leave an undiscoverable object outside quota and retention accounting.
The alarm passes an absolute deadline derived from its start into container
startup and execution; the container phase ends three minutes before the
platform's 15-minute alarm limit so failure persistence and cleanup retain a
margin.

Scheduled maintenance calls `processCrmBrochureJobs`. It re-enqueues queued,
retryable and stale-running reservations so a deployment, lost alarm or
interrupted Worker cannot strand accepted work. The agency ID and job ID remain
paired through the Durable Object task and every database read, write, R2 key and
container authorisation check. Retention and rearm work remain batch-bounded, but
their starting offsets rotate hourly and wrap across the eligible set. Persistent
failures are retried without pinning every newer cleanup or recovery candidate
behind the first batch; job and retention timestamps retain their original
meaning.

## Storage policy

CRM brochure storage is bounded per agency by `MAX_STORAGE_BYTES`, with the same
1 GiB maximum/default used by private workspace storage. Admission counts:

- all persisted CRM brochure source bytes;
- all persisted CRM brochure output bytes; and
- a 20 MiB output reservation for every queued, running or retryable render.

The reservation insert repeats the calculation atomically in D1. Concurrent
requests therefore cannot both consume the same remaining allowance. A request
that would exceed the allowance fails closed with HTTP 507 before it is accepted.
No new table or second property master is used.

Successful source snapshots and generated files are retained: they may support a
published or approved CRM brochure, and DSH cannot infer external publication or
approval state. Blocked jobs are also retained because their review issues are
actionable. Scheduled retention removes only failed jobs whose last update is
more than 30 days old. It deletes only keys under the exact
`crm-estate/<agency-id>/` prefix, deletes the reservation (and its existing
cascading asset rows) only after every object deletion succeeds, and retries a
failed cleanup on a later schedule. This cleanup can make an expired failed
idempotency key reusable; it never applies to successful or blocked jobs.

The CRM copies a ready pack into its own document store before acknowledging its
exact manifest to `POST /crm/brochures/jobs/<job-id>/acknowledge`. DSH accepts an
acknowledgement only for the same agency, succeeded job, CRM brochure ID and full
persisted artifact manifest. It then deletes only the exact source and output
prefixes for that job, removes asset rows only after every R2 deletion succeeds,
and preserves the reservation as the idempotency tombstone. The acknowledged
manifest is retained inside that existing snapshot, so a retry after a crash or
lost response is verifiable and idempotent. Successful jobs without this durable
acknowledgement are never purged; delivery or polling alone cannot delete them.

