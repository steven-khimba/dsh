import { useCallback, useState } from "react";
import { encodeSignedReport, registerObject, registerRecords, registerText, type PropertyRegisterClient, type RegisterRecord } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { ResidentialRegistrations } from "./ResidentialRegistrations.js";
import { ResidentialRentReviews } from "./ResidentialRentReviews.js";
import { ResidentialNoticePacks } from "./ResidentialNoticePacks.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";
import { RegisterEvidenceDocumentPages, useRegisterEvidenceDocuments } from "./register-evidence-documents.js";

type Props = { readonly operation: PropertyRegisterClient; readonly tenancy: RegisterRecord };
type DeadlineKind = "arrears_warning" | "rent_review_copy" | "termination_copy";
type Row = ReturnType<typeof registerObject>;
const declaration = "I checked that the residential tenancy rules apply and verified the dates against the receipt evidence.";

export function ResidentialDeadlines(props: Props) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Residential notice deadlines</summary>
    {open ? <DeadlineForm {...props} /> : null}
  </details>;
}

function DeadlineForm({ operation, tenancy }: Props) {
  const [kind, setKind] = useState<DeadlineKind>("rent_review_copy");
  const [review, setReview] = useState<{ readonly basis: Row; readonly result: Row }>();
  const [saved, setSaved] = useState(false);
  const [cursor, setCursor] = useState<Row>();
  const load = useCallback(async (signal: AbortSignal) => {
    const context = registerObject(await operation("managed_tenancy.rtb.deadline.context", {
      tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision,
    }, { signal }));
    const transactionId = registerText(context["transactionId"]);
    if (!transactionId) throw new Error("The letting reference is unavailable.");
    const tenants = registerRecords(context["tenants"]).map(registerObject);
    return { transactionId, tenants };
  }, [operation, tenancy.id, tenancy.revision]);
  const resource = useRegisterResource(load);
  const loadDrafts = useCallback(async (signal: AbortSignal) => {
    const data = registerObject(await operation("managed_tenancy.rtb.deadline.list", {
      tenancyId: tenancy.id, ...(cursor ? { cursor } : {}), limit: 30,
    }, { signal }));
    return { records: registerRecords(data["records"]).map(registerObject),
      next: data["next"] ? registerObject(data["next"]) : undefined };
  }, [cursor, operation, tenancy.id]);
  const drafts = useRegisterResource(loadDrafts);
  const upload = useRegisterMutation(operation);
  const preview = useRegisterMutation(operation);
  const save = useRegisterMutation(operation);
  const data = resource.data;
  const evidence = useRegisterEvidenceDocuments(operation, "letting_correspondence", data?.transactionId);
  return <section>
    <p>Prepare a review of the RTB copy deadline or arrears payment window using evidence of receipt.</p>
    {resource.loading ? <Status message="Loading the residential letting…" /> : null}
    {resource.failure ? <Status message={resource.failure} error /> : null}
    {data ? <details>
      <summary>File reviewed receipt evidence</summary>
      <form onSubmit={event => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        upload.run("document.create", async () => {
          const file = values.get("file");
          if (!(file instanceof File)) throw new Error("Choose a copy of the receipt evidence.");
          return {
            ownerKind: "letting_transaction", ownerId: data.transactionId, classification: "correspondence",
            source: "rtb_notice_receipt", verificationStatus: "reviewed", accessLevel: "restricted",
            filename: file.name, contentType: "application/pdf", contentBase64: await encodeSignedReport(file),
          };
        }, response => { evidence.addUploaded(response); setReview(undefined); setSaved(false); }).catch(() => undefined);
      }}>
        <label>Receipt evidence PDF <input type="file" name="file" accept=".pdf,application/pdf" required /></label>
        <label><input type="checkbox" required />I checked that this document proves receipt for this letting.</label>
        <Status message={upload.failure ?? ""} error={Boolean(upload.failure)} />
        <button type="submit" className="secondary" disabled={upload.busy}>File restricted evidence</button>
      </form>
    </details> : null}
    {data ? <RegisterEvidenceDocumentPages documents={evidence} /> : null}
    {data && !evidence.loading && !evidence.failure && !evidence.documents.length && !evidence.more
      ? <Status message="File reviewed evidence before calculating the deadline." /> : null}
    {data && evidence.documents.length ? <form onChange={() => { setReview(undefined); setSaved(false); }} onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const proof = (prefix: string, optional = false) => {
        const receivedOn = formText(values, `${prefix}-date`);
        const documentId = formText(values, `${prefix}-document`);
        if (optional && !receivedOn && !documentId) return null;
        const document = evidence.documents.find(item => item["id"] === documentId);
        if (!receivedOn || !document) throw new Error("Enter the receipt date and select its reviewed document.");
        return { receivedOn, documentId, documentVersion: document["revision"], documentDigest: document["digest"] };
      };
      let basis: Row = {};
      preview.run("managed_tenancy.rtb.deadline.preview", () => {
        basis = {
        tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision, kind,
        tenantReceipts: data.tenants.map((tenant, index) => ({ ...proof(`tenant-${String(index)}`), tenantPartyId: tenant["id"] })),
        rtbReceipt: proof("rtb", kind !== "arrears_warning"), reviewDeclaration: declaration,
        };
        return basis;
      }, response => { setReview({ basis, result: registerObject(response) }); setSaved(false); }).catch(() => undefined);
    }}>
      <fieldset disabled={preview.busy || upload.busy || save.busy}>
        <legend>Review receipt dates</legend>
        <label>Deadline type <select value={kind} onChange={event => { setKind(event.target.value as DeadlineKind); }}>
          <option value="rent_review_copy">Rent review notice copy</option>
          <option value="termination_copy">Termination notice copy</option>
          <option value="arrears_warning">Arrears warning payment window</option>
        </select></label>
        {data.tenants.map((tenant, index) => <ReceiptFields key={String(tenant["id"])} prefix={`tenant-${String(index)}`}
          label={registerText(tenant["label"]) ?? "Tenant"} required documents={evidence.documents} />)}
        <ReceiptFields label="RTB" prefix="rtb" required={kind === "arrears_warning"} documents={evidence.documents} />
        <label><input type="checkbox" required />{declaration}</label>
        <Status message={preview.failure ?? ""} error={Boolean(preview.failure)} />
        <button type="submit" className="secondary">Review deadline</button>
      </fieldset>
    </form> : null}
    {review ? <section>
      <h3>{deadlineLabel(review.result)} · {registerText(review.result["deadlineOn"])}</h3>
      <p>Based on receipt on {registerText(review.result["triggerOn"])}. Confirm this calculation before using it in a notice pack.</p>
      <DeadlineReceiptOutcome result={review.result} />
      {saved ? <Status message="Deadline draft saved." /> : <button type="button" className="secondary"
        disabled={save.busy || preview.busy} onClick={() => {
          save.run("managed_tenancy.rtb.deadline.record", () => ({ basis: review.basis, expectedPreview: review.result }), () => {
            setSaved(true);
            setCursor(undefined);
            drafts.refresh();
          }).catch(() => undefined);
        }}>Save deadline draft</button>}
      <Status message={save.failure ?? ""} error={Boolean(save.failure)} />
    </section> : null}
    {drafts.failure ? <Status message={drafts.failure} error /> : null}
    {drafts.data?.records.length ? <section>
      <h3>Recorded deadline drafts</h3>
      <ul>{drafts.data.records.map(draft => {
        const result = registerObject(draft["result"]);
        return <li key={String(draft["id"])}>{deadlineLabel(result)} · {registerText(result["deadlineOn"])}
          {" · "}saved {registerText(draft["createdAt"])?.slice(0, 10)}
          <DeadlineReceiptOutcome result={result} />
        </li>;
      })}</ul>
      {cursor ? <button type="button" className="secondary" onClick={() => { setCursor(undefined); }}>First drafts</button> : null}
      {drafts.data.next ? <button type="button" className="secondary" onClick={() => { setCursor(drafts.data?.next); }}>Older drafts</button> : null}
    </section> : null}
    {data ? <ResidentialRegistrations tenancy={tenancy} documents={evidence.documents} operation={operation} /> : null}
    {data ? <ResidentialRentReviews tenancy={tenancy} documents={evidence.documents} operation={operation} /> : null}
    {data ? <ResidentialNoticePacks tenancy={tenancy} transactionId={data.transactionId} drafts={drafts.data?.records ?? []}
      evidence={evidence} operation={operation} /> : null}
  </section>;
}

function deadlineLabel(result: Row): string {
  return result["meaning"] === "arrears_payment_window_end" ? "Arrears payment window end" : "RTB copy deadline";
}

function DeadlineReceiptOutcome({ result }: { readonly result: Row }) {
  const receiptDate = registerText(result["rtbReceivedOn"]);
  const outcomes = {
    receipt_not_recorded: "RTB receipt has not been recorded.",
    requires_review: "The RTB receipt predates the tenant receipt. Confirm these dates manually.",
    within_window: "The RTB received the copy within the recorded window.",
    after_window: "The RTB received the copy after the recorded deadline.",
  };
  const status = registerText(result["copyStatus"]);
  const outcome = status && Object.hasOwn(outcomes, status) ? outcomes[status as keyof typeof outcomes] : undefined;
  return receiptDate || outcome ? <p>{receiptDate ? `RTB receipt date ${receiptDate}.` : null}{receiptDate && outcome ? " " : null}{outcome}</p> : null;
}

function ReceiptFields({ label, prefix, required, documents }: {
  readonly label: string;
  readonly prefix: string;
  readonly required: boolean;
  readonly documents: readonly ReturnType<typeof registerObject>[];
}) {
  return <fieldset>
    <legend>{label}</legend>
    <label>Receipt date <input name={`${prefix}-date`} type="date" required={required} /></label>
    <label>Reviewed evidence <select name={`${prefix}-document`} required={required}>
      <option value="">Select a document</option>
      {documents.map(document => <option key={String(document["id"])} value={String(document["id"])}>{registerText(document["filename"])}</option>)}
    </select></label>
  </fieldset>;
}
