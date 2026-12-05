import { useCallback, useEffect, useRef, useState } from "react";
import type { StaffMember } from "../../adapters/people-client.js";
import { registerObject, registerRecords, registerText, type PropertyRegisterClient, type RegisterRecord } from "../../adapters/property-register-client.js";
import { localDateTimeInputIso } from "../../shared/date-time.js";
import { errorMessage, formText, Status } from "./internal.js";
import { humanise } from "./model.js";
import { StaffPicker, useRegisterMutation, useRegisterResource } from "./register-controls.js";

type StaffLoader = (signal: AbortSignal) => Promise<readonly StaffMember[]>;
type ReviewProps = {
  readonly request: RegisterRecord;
  readonly operation: PropertyRegisterClient;
  readonly administrator: boolean;
  readonly loadStaff?: StaffLoader;
  readonly onDecision: () => void;
};

function requiredText(value: unknown) {
  const parsed = registerText(value);
  if (!parsed) throw new Error("The CRM returned incomplete reviewer details.");
  return parsed;
}

function parseReview(value: unknown) {
  const doc = registerObject(value);
  return {
    item: requiredText(doc["item"]), documentId: requiredText(doc["documentId"]), filename: requiredText(doc["filename"]),
    grants: registerRecords(doc["grants"]).map(value => {
      const grant = registerObject(value);
      return {
        taskId: requiredText(grant["taskId"]), reviewerId: registerText(grant["reviewerId"]),
        expiresAt: requiredText(grant["expiresAt"]),
        assignedToMe: grant["assignedToMe"] === true,
      };
    }),
  };
}
type ReviewDocument = ReturnType<typeof parseReview>;

export function BuyerEvidenceReview(props: ReviewProps) {
  const [expanded, setExpanded] = useState(false);
  return <details onToggle={event => { setExpanded(event.currentTarget.open); }}>
    <summary>{props.administrator ? "Review access" : "Evidence assigned to me"}</summary>
    {expanded ? <ReviewAssignments {...props} /> : null}
  </details>;
}

const noStaff: StaffLoader = () => Promise.resolve([]);

function ReviewAssignments({ request, operation, administrator, loadStaff = noStaff, onDecision }: ReviewProps) {
  const load = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("buyer_evidence.review.list", { id: request.id }, { signal }));
    return { documents: registerRecords(result["documents"]).map(parseReview), canDecide: result["canDecide"] === true };
  }, [operation, request.id]);
  const reviews = useRegisterResource(load);
  const staff = useRegisterResource(administrator && reviews.data?.documents.length ? loadStaff : noStaff);
  if (reviews.loading) return <Status message="Loading review access…" />;
  if (reviews.failure) return <>
    <Status message={reviews.failure} error />
    <button type="button" className="secondary" onClick={reviews.refresh}>Retry</button>
  </>;
  if (reviews.data?.documents.length === 0) return <Status message={administrator
    ? "No current evidence documents are available for assignment."
    : "There are no current evidence documents assigned to you."} />;
  return <>
    {staff.failure ? <Status message={staff.failure} error /> : null}
    {reviews.data?.documents.map(item => <ReviewItem key={item.documentId} item={item} request={request}
      operation={operation} administrator={administrator} staff={staff.data ?? []} refresh={reviews.refresh} />)}
    {reviews.data?.canDecide && !request.data["decision"] ?
      <ReviewDecision request={request} operation={operation} onSaved={() => { reviews.refresh(); onDecision(); }} /> : null}
  </>;
}

function ReviewDecision({ request, operation, onSaved }: {
  readonly request: RegisterRecord;
  readonly operation: PropertyRegisterClient;
  readonly onSaved: () => void;
}) {
  const mutation = useRegisterMutation(operation);
  const [outcome, setOutcome] = useState("");
  const declaration = "I reviewed the current evidence for this request and recorded the outcome.";
  const financial = request.data["purpose"] === "financial_readiness";
  return <form onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    mutation.run("buyer_evidence.review.decide", () => ({
      id: request.id, expectedRevision: request.revision, outcome,
      reviewDueOn: formText(form, "reviewDueOn") || null, declaration,
    }), onSaved).catch(() => undefined);
  }}>
    <fieldset disabled={mutation.busy}>
      <legend>Record the review outcome</legend>
      <label>Outcome <select required value={outcome} onChange={event => { setOutcome(event.target.value); }}>
        <option value="">Select an outcome</option>
        <option value={financial ? "financially_ready" : "checks_complete"}>{financial ? "Financially ready" : "Checks complete"}</option>
        <option value="follow_up_required">Follow-up required</option>
      </select></label>
      <label>Next review date <input name="reviewDueOn" type="date" required={outcome === "follow_up_required"} /></label>
      <label><input type="checkbox" required />{declaration}</label>
      <Status message={mutation.failure ?? ""} error={Boolean(mutation.failure)} />
      <button type="submit" className="secondary">Save review outcome</button>
    </fieldset>
  </form>;
}

function ReviewItem({ item, request, operation, administrator, staff, refresh }: {
  readonly item: ReviewDocument;
  readonly request: RegisterRecord;
  readonly operation: PropertyRegisterClient;
  readonly administrator: boolean;
  readonly staff: readonly StaffMember[];
  readonly refresh: () => void;
}) {
  const mutation = useRegisterMutation(operation);
  const [downloadError, setDownloadError] = useState("");
  const [downloading, setDownloading] = useState(false);
  const [validation, setValidation] = useState("");
  const requestInFlight = useRef<AbortController | null>(null);
  useEffect(() => () => { requestInFlight.current?.abort(); }, []);

  async function download(taskId: string) {
    if (requestInFlight.current) return;
    const controller = new AbortController();
    requestInFlight.current = controller;
    setDownloading(true);
    setDownloadError("");
    try {
      const result = registerObject(await operation("document.content", { documentId: item.documentId, taskId }, { signal: controller.signal }));
      controller.signal.throwIfAborted();
      const bytes = Uint8Array.from(atob(requiredText(result["contentBase64"])), character => character.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = item.filename;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => { URL.revokeObjectURL(url); }, 1_000);
    } catch (error) {
      if (!controller.signal.aborted) setDownloadError(errorMessage(error));
    } finally {
      requestInFlight.current = null;
      if (!controller.signal.aborted) setDownloading(false);
    }
  }

  return <section>
    <h5>{humanise(item.item)} · {item.filename}</h5>
    {administrator ? <>
      {item.grants.length ? <ul>{item.grants.map(grant => <li key={grant.taskId}>
        {staff.find(member => member.id === grant.reviewerId)?.name ?? "Assigned reviewer"}
        {" · until "}{new Date(grant.expiresAt).toLocaleString("en-IE", { timeZone: "Europe/Dublin" })}
        <button type="button" className="secondary" disabled={mutation.busy || !grant.reviewerId} onClick={() => {
          mutation.run("buyer_evidence.review.revoke", () => ({
            id: request.id, documentId: item.documentId, taskId: grant.taskId, reviewerId: grant.reviewerId,
          }), refresh).catch(() => undefined);
        }}>Revoke review access</button>
      </li>)}</ul> : <p>No reviewer is assigned.</p>}
      {staff.length ? <form onSubmit={event => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        const reviewerId = formText(values, "reviewer");
        const expiry = formText(values, "expiry");
        if (!reviewerId || !expiry) { setValidation("Choose a reviewer and an access expiry."); return; }
        setValidation("");
        mutation.run("buyer_evidence.review.assign", () => {
          const expiresAt = localDateTimeInputIso(expiry);
          if (!expiresAt) throw new RangeError("Choose a valid review access expiry.");
          return { id: request.id, expectedRevision: request.revision, item: item.item, reviewerId, expiresAt };
        }, refresh).catch(() => undefined);
      }}>
        <fieldset disabled={mutation.busy}>
          <legend>Assign a reviewer</legend>
          <StaffPicker name="reviewer" label="Reviewer" staff={staff} required />
          <label>Review access expires<input type="datetime-local" name="expiry" required /></label>
          <button type="submit" className="secondary">Grant review access</button>
        </fieldset>
      </form> : null}
      <Status message={validation || mutation.failure || ""} error={Boolean(validation || mutation.failure)} />
    </> : null}
    {item.grants.filter(grant => !administrator || grant.assignedToMe).map(grant =>
      <button key={grant.taskId} type="button" className="secondary" disabled={downloading} onClick={() => {
        download(grant.taskId).catch(() => undefined);
      }}>Download evidence</button>)}
    <Status message={downloadError} error={Boolean(downloadError)} />
  </section>;
}
