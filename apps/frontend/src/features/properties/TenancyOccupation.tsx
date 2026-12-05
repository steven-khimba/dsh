import { useCallback, useState } from "react";
import { encodeSignedReport, registerObject, registerText, type PropertyRegisterClient, type RegisterRecord } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";
import { RegisterEvidenceDocumentPages, useRegisterEvidenceDocuments } from "./register-evidence-documents.js";

type Props = { readonly tenancy: RegisterRecord; readonly operation: PropertyRegisterClient; readonly administrator: boolean };
const declaration = "I verified that occupation ended on this date and checked the evidence for this tenancy.";
const reconciliationDeclaration = "I rechecked the same occupation end against the current evidence and verified the original date and outcome.";

export function TenancyOccupation({ tenancy, operation, administrator }: Props) {
  const [open, setOpen] = useState(false);
  const load = useCallback(async (signal: AbortSignal) => {
    const result = await operation("managed_tenancy.occupation.get_end", {
      tenancyId: tenancy.id, ...(administrator ? { includeRecoveryStatus: true } : {}),
    }, { signal });
    return result === null ? null : registerObject(result);
  }, [administrator, operation, tenancy.id]);
  const ended = useRegisterResource(load);
  const transactionId = registerText(tenancy.data["lettingTransactionId"]);
  if (ended.failure) return <><Status message={ended.failure} error />
    <button className="secondary" type="button" onClick={ended.refresh}>Reload occupation status</button></>;
  if (ended.data?.["id"]) return <p>Occupation ended on {registerText(ended.data["lastOccupiedOn"])}. Review outstanding charges and client money in the ledger.</p>;
  if (ended.loading || !administrator || !transactionId) return null;
  return <details open={open} onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Record end of occupation</summary>
    {open ? <OccupationForm tenancy={tenancy} operation={operation} transactionId={transactionId}
      recoveryStatus={registerText(ended.data?.["recoveryStatus"])} onRecorded={ended.refresh} /> : null}
  </details>;
}

function OccupationForm({ tenancy, operation, transactionId, recoveryStatus, onRecorded }: Pick<Props, "tenancy" | "operation"> & {
  readonly transactionId: string;
  readonly recoveryStatus: string | null;
  readonly onRecorded: () => void;
}) {
  const documents = useRegisterEvidenceDocuments(operation, "letting_correspondence", transactionId);
  const upload = useRegisterMutation(operation);
  const record = useRegisterMutation(operation);
  const reconciling = recoveryStatus === "review_current_evidence";
  return <>
    <p>Record the actual last day the tenant occupied the property. The client matter stays open for financial close.</p>
    {reconciling ? <Status message="Tenant access is already disabled. Verify the original last day and recorded outcome against current evidence to complete the occupation record." /> : null}
    {recoveryStatus === "retry_original_evidence" ? <Status message="Tenant access is already disabled. Retry with the original date, outcome and exact evidence to complete this occupation record." /> : null}
    <details>
      <summary>File reviewed check-out evidence</summary>
      <form onSubmit={event => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        upload.run("document.create", async () => {
          const file = values.get("file");
          if (!(file instanceof File)) throw new Error("Choose a copy of the check-out evidence.");
          return {
            ownerKind: "letting_transaction", ownerId: transactionId, classification: "correspondence", source: "tenancy_check_out",
            verificationStatus: "reviewed", accessLevel: "restricted", filename: file.name,
            contentType: "application/pdf", contentBase64: await encodeSignedReport(file),
          };
        }, documents.addUploaded).catch(() => undefined);
      }}>
        <label>Check-out evidence PDF <input type="file" name="file" accept=".pdf,application/pdf" required /></label>
        <label><input type="checkbox" required />I checked that this document supports the date occupation ended.</label>
        <Status message={upload.failure ?? ""} error={Boolean(upload.failure)} />
        <button type="submit" className="secondary" disabled={upload.busy}>File check-out evidence</button>
      </form>
    </details>
    <RegisterEvidenceDocumentPages documents={documents} />
    {documents.documents.length ? <form onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      record.run("managed_tenancy.occupation.record_end", () => {
        const proof = documents.documents.find(document => document["id"] === formText(values, "proof"));
        if (!proof) throw new Error("Choose the reviewed check-out evidence.");
        return { tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision, lastOccupiedOn: formText(values, "last"),
          route: formText(values, "route"), declaration, ...(reconciling ? { reconciliationDeclaration } : {}),
          evidence: { receivedOn: formText(values, "received"),
            documentId: proof["id"], documentVersion: proof["revision"], documentDigest: proof["digest"] } };
      }, onRecorded).catch(() => undefined);
    }}>
      <fieldset disabled={record.busy || upload.busy}>
        <label>Last day occupied <input type="date" name="last" required /></label>
        <label>Recorded outcome <select name="route" required>
          <option value="">Select an outcome</option>
          <option value="agreed_surrender">Agreed surrender</option>
          <option value="documented_check_out">Documented check-out</option>
          <option value="other_reviewed_outcome">Other reviewed outcome</option>
        </select></label>
        <label>Evidence received on <input type="date" name="received" required /></label>
        <label>Reviewed check-out evidence <select name="proof" required>
          <option value="">Select a document</option>
          {documents.documents.map(item => <option key={String(item["id"])} value={String(item["id"])}>{registerText(item["filename"])}</option>)}
        </select></label>
        <label><input type="checkbox" required />{declaration}</label>
        {reconciling ? <label><input type="checkbox" required />{reconciliationDeclaration}</label> : null}
        <Status message={record.failure ?? ""} error={Boolean(record.failure)} />
        {record.failure ? <button className="secondary" type="button" onClick={onRecorded}>Reload occupation status</button> : null}
        <button type="submit" className="secondary">{reconciling ? "Reconcile occupation end" : "Save occupation end"}</button>
      </fieldset>
    </form> : null}
  </>;
}
