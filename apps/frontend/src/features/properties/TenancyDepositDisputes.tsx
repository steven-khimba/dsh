import { useCallback, useState } from "react";
import { encodeSignedReport, registerObject, registerRecord, registerRecords, registerText, type PropertyRegisterClient, type RegisterRecord } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { humanise } from "./model.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

type Props = { readonly tenancy: RegisterRecord; readonly operation: PropertyRegisterClient; readonly transactionId: string };
type Row = ReturnType<typeof registerObject>;
const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });
const resolutionDeclaration = "I recorded the evidenced outcome of this deposit dispute.";

function cents(input: string): number {
  const parsed = /^(\d{1,12})(?:\.(\d{1,2}))?$/u.exec(input);
  if (!parsed) throw new RangeError("Enter an amount in euros and cents.");
  return Number(parsed[1]) * 100 + Number((parsed[2] ?? "").padEnd(2, "0"));
}

function amount(input: unknown): string {
  return typeof input === "number" ? euro.format(input / 100) : "Unavailable";
}

export function TenancyDepositDisputes({ tenancy, operation }: Pick<Props, "tenancy" | "operation">) {
  const [open, setOpen] = useState(false);
  const transactionId = registerText(tenancy.data["lettingTransactionId"]);
  const deposit = tenancy.data["depositCents"];
  if (!transactionId || typeof deposit !== "number" || deposit <= 0) return null;
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Deposit disputes</summary>
    {open ? <Disputes tenancy={tenancy} operation={operation} transactionId={transactionId} /> : null}
  </details>;
}

function Disputes({ tenancy, operation, transactionId }: Props) {
  const [after, setAfter] = useState<string>();
  const load = useCallback(async (signal: AbortSignal) => {
    const [disputes, documents] = await Promise.all([
      operation("managed_tenancy.deposit_dispute.list", { tenancyId: tenancy.id, ...(after ? { after } : {}) }, { signal }),
      operation("document.search", { ownerKind: "letting_transaction", ownerId: transactionId, classification: "correspondence", limit: 100 }, { signal }),
    ]);
    const result = registerObject(disputes);
    return { records: registerRecords(result["records"]).map(registerRecord), next: registerText(result["next"]),
      documents: registerRecords(registerObject(documents)["documents"]).map(registerObject).filter(document =>
        document["accessLevel"] === "restricted" && ["reviewed", "verified"].includes(registerText(document["verificationStatus"]) ?? "")) };
  }, [operation, tenancy.id, transactionId, after]);
  const resource = useRegisterResource(load);
  const upload = useRegisterMutation(operation);
  const data = resource.data;
  return <section>
    <p>Record the dispute and any externally confirmed outcome. Handle refunds and releases in the accounting workflow.</p>
    {resource.failure ? <Status message={resource.failure} error /> : null}
    {resource.loading ? <Status message="Loading deposit disputes…" /> : null}
    <details>
      <summary>File reviewed deposit dispute evidence</summary>
      <form onSubmit={event => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        upload.run("document.create", async () => {
          const file = values.get("file");
          if (!(file instanceof File)) throw new Error("Choose the evidence PDF.");
          return { ownerKind: "letting_transaction", ownerId: transactionId, classification: "correspondence",
            source: "tenancy_deposit_dispute_evidence", filename: file.name, contentType: "application/pdf",
            verificationStatus: "reviewed", accessLevel: "restricted", contentBase64: await encodeSignedReport(file) };
        }, resource.refresh).catch(() => undefined);
      }}>
        <label>Deposit dispute evidence PDF <input type="file" name="file" accept=".pdf,application/pdf" required /></label>
        <label><input type="checkbox" required />I verified the evidence for this dispute or outcome.</label>
        <Status message={upload.failure ?? ""} error={Boolean(upload.failure)} />
        <button type="submit" className="secondary" disabled={upload.busy}>File deposit dispute evidence</button>
      </form>
    </details>
    {data?.records.map(dispute => <section key={dispute.id}>
      <h3>{amount(dispute.data["amountDisputedCents"])} · {humanise(registerText(dispute.data["status"]) ?? "")}</h3>
      <p>{humanise(registerText(dispute.data["reason"]) ?? "")} · raised {registerText(dispute.data["raisedOn"])}</p>
      {dispute.data["resolution"] ? <Outcome data={registerObject(dispute.data["resolution"])} /> : <DisputeForm operation={operation}
        tenancy={tenancy} dispute={dispute} documents={data.documents} refresh={resource.refresh} />}
    </section>)}
    {data && !after && !data.records.some(dispute => dispute.data["status"] === "open") ? <DisputeForm operation={operation}
      tenancy={tenancy} documents={data.documents} refresh={resource.refresh} /> : null}
    {after ? <button className="secondary" type="button" onClick={() => { setAfter(undefined); }}>First disputes</button> : null}
    {data?.next ? <button className="secondary" type="button" onClick={() => { setAfter(data.next ?? undefined); }}>More disputes</button> : null}
  </section>;
}

function Outcome({ data }: { readonly data: Row }) {
  return <dl>
    <dt>Outcome date</dt><dd>{registerText(data["resolvedOn"])}</dd>
    <dt>Tenant entitlement</dt><dd>{amount(data["tenantEntitlementCents"])}</dd>
    <dt>Landlord entitlement</dt><dd>{amount(data["stipulatedLandlordEntitlementCents"])}</dd>
  </dl>;
}

function DisputeForm({ operation, tenancy, dispute, documents, refresh }: {
  readonly operation: PropertyRegisterClient; readonly tenancy: RegisterRecord; readonly dispute?: RegisterRecord;
  readonly documents: readonly Row[]; readonly refresh: () => void;
}) {
  const mutation = useRegisterMutation(operation);
  return <details>
    <summary>{dispute ? "Record deposit dispute outcome" : "Record a deposit dispute"}</summary>
    {documents.length ? <form aria-label={dispute ? "Record deposit dispute outcome" : "Record a deposit dispute"} onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      mutation.run(dispute ? "managed_tenancy.deposit_dispute.record_resolution" : "managed_tenancy.deposit_dispute.record", () => {
        const document = documents.find(entry => entry["id"] === formText(values, "document"));
        if (!document) throw new Error("Choose the exact reviewed evidence.");
        const evidence = { receivedOn: formText(values, "received"), documentId: document["id"],
          documentDigest: document["digest"], documentVersion: document["revision"] };
        return dispute ? { id: dispute.id, expectedRevision: dispute.revision, declaration: resolutionDeclaration, resolution: {
          resolvedOn: formText(values, "event"), route: formText(values, "route"), evidence,
          tenantEntitlementCents: cents(formText(values, "tenant")), stipulatedLandlordEntitlementCents: cents(formText(values, "landlord")),
        } } : { tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision, amountDisputedCents: cents(formText(values, "disputed")),
          raisedOn: formText(values, "event"), reason: formText(values, "reason"), evidence };
      }, refresh).catch(() => undefined);
    }}>
      <fieldset disabled={mutation.busy}>
        <label>{dispute ? "Outcome date" : "Dispute raised on"} <input type="date" name="event" required /></label>
        {dispute ? <>
          <label>Outcome source <select name="route" required>
            <option value="">Select a source</option><option value="signed_agreement">Signed agreement</option>
            <option value="rtb_outcome">RTB outcome</option><option value="other_external_decision">Other external decision</option>
          </select></label>
          <label>Tenant entitlement (€) <input name="tenant" inputMode="decimal" required /></label>
          <label>Landlord entitlement (€) <input name="landlord" inputMode="decimal" required /></label>
        </> : <>
          <label>Disputed amount (€) <input name="disputed" inputMode="decimal" required /></label>
          <label>Reason <select name="reason" required>
            <option value="">Select a reason</option><option value="deduction_disputed">Deduction disputed</option>
            <option value="refund_disputed">Refund disputed</option><option value="deposit_entitlement_disputed">Entitlement disputed</option>
            <option value="other">Other reviewed reason</option>
          </select></label>
        </>}
        <label>Evidence received on <input name="received" type="date" required /></label>
        <label>Reviewed dispute evidence <select name="document" required>
          <option value="">Select a document</option>
          {documents.map(document => <option key={String(document["id"])} value={String(document["id"])}>{registerText(document["filename"])}</option>)}
        </select></label>
        <label><input type="checkbox" required />{dispute ? resolutionDeclaration : "I checked the date, amount and evidence against this tenancy."}</label>
        <Status message={mutation.failure ?? ""} error={Boolean(mutation.failure)} />
        <button type="submit" className="secondary">{dispute ? "Save reviewed outcome" : "Save deposit dispute"}</button>
      </fieldset>
    </form> : <Status message="File reviewed dispute evidence first." />}
  </details>;
}
