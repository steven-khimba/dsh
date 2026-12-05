import { useCallback, useState } from "react";
import { encodeSignedReport, registerObject, registerRecords, registerText, type PropertyRegisterClient, type RegisterRecord } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

type Row = ReturnType<typeof registerObject>;
const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });

function amount(value: unknown): string {
  return typeof value === "number" && Number.isSafeInteger(value) ? euro.format(value / 100) : "Unavailable";
}

interface ReceiptProps {
  readonly operation: PropertyRegisterClient;
  readonly tenancy: RegisterRecord;
}

export function TenancyRentReceipt(props: ReceiptProps) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Allocate a rent receipt</summary>
    {open ? <ReceiptSource {...props} /> : null}
  </details>;
}

function ReceiptSource(props: ReceiptProps) {
  const { operation } = props;
  const [before, setBefore] = useState<Row>();
  const [importId, setImportId] = useState("");
  const load = useCallback(async (signal: AbortSignal) => {
    const status = registerObject(await operation("ledger.status", {}, { signal }));
    if (status["active"] !== true) return null;
    const result = registerObject(await operation("ledger.client_receipt.sources", {
      purpose: "allocate", ...(before ? { before } : {}),
    }, { signal }));
    return { statements: registerRecords(result["statements"]).map(registerObject),
      next: result["next"] ? registerObject(result["next"]) : undefined };
  }, [before, operation]);
  const resource = useRegisterResource(load);
  return <>
    {resource.loading ? <Status message="Loading reviewed statements…" /> : null}
    {resource.failure ? <div>
      <Status message={resource.failure} error />
      <button className="secondary" type="button" onClick={resource.refresh}>Retry statements</button>
    </div> : null}
    {resource.data === null ? <Status message="Activate the supporting ledger first." /> : null}
    {resource.data?.statements.length === 0 ? <Status message="No approved client bank statements with receipts awaiting allocation on this page." /> : null}
    {resource.data?.statements.length ? <label>Reviewed client bank statement <select value={importId} onChange={event => { setImportId(event.target.value); }}>
      <option value="">Select a statement</option>
      {resource.data.statements.map(item => <option key={String(item["id"])} value={String(item["id"])}>
        {[registerText(item["sourceRef"]), registerText(item["periodEnd"])].filter(Boolean).join(" · ")}
      </option>)}
    </select></label> : null}
    {before ? <button className="secondary" type="button" onClick={() => { setBefore(undefined); setImportId(""); }}>Most recent receipt statements</button> : null}
    {resource.data?.next ? <button className="secondary" type="button" onClick={() => { setBefore(resource.data?.next); setImportId(""); }}>Older receipt statements</button> : null}
    {importId ? <StatementReceipts key={importId} {...props} importId={importId} /> : null}
  </>;
}

function StatementReceipts(props: ReceiptProps & { readonly importId: string }) {
  const { operation, importId } = props;
  const [rowId, setRowId] = useState("");
  const [filter, setFilter] = useState("");
  const [posted, setPosted] = useState("");
  const load = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("ledger.statement.review_queue", { importId }, { signal }));
    const statement = registerRecords(result["imports"]).map(registerObject).find(item => item["id"] === importId);
    if (!statement || statement["review_status"] !== "approved") throw new Error("The statement is no longer approved.");
    return registerRecords(statement["rows"]).map(registerObject).filter(row =>
      row["review_status"] === "approved" && (!row["posted_journal_id"] || row["held_for_allocation"] === 1 ||
        registerText(row["held_allocation_journal_id"])) && !row["unallocated_reason"]
      && typeof row["credit_cents"] === "number" && row["credit_cents"] > 0);
  }, [importId, operation]);
  const resource = useRegisterResource(load);
  const matches = resource.data?.filter(item => [item["description"], item["transaction_date"], amount(item["credit_cents"])]
    .map(String).join(" ").toLowerCase().includes(filter.toLowerCase().trim())) ?? [];
  return <>
    {posted ? <Status message={posted} /> : null}
    {resource.loading ? <Status message="Loading approved receipts…" /> : null}
    {resource.failure ? <div>
      <Status message={resource.failure} error />
      <button className="secondary" type="button" onClick={resource.refresh}>Retry receipts</button>
    </div> : null}
    {resource.data?.length === 0 ? <Status message="No receipts are available to allocate or correct in this statement." /> : null}
    {resource.data?.length ? <>
      <label>Search receipts <input type="search" value={filter} onChange={event => {
        setFilter(event.target.value);
        setRowId("");
      }} /></label>
      <label>Approved receipt <select value={rowId} onChange={event => { setRowId(event.target.value); setPosted(""); }}>
        <option value="">Select a receipt</option>
        {matches.slice(0, 100).map(row => <option key={String(row["id"])} value={String(row["id"])}>
          {String(row["transaction_date"])} · {amount(row["credit_cents"])} · {registerText(row["description"])}
          {row["held_for_allocation"] === 1 ? " · Held as unallocated" :
            registerText(row["held_allocation_journal_id"]) ? " · Reviewed allocation" : ""}
        </option>)}
      </select></label>
      {matches.length > 100 ? <Status message="Showing the first 100 receipts. Search by date, amount or description to narrow the results." /> : null}
    </> : null}
    {rowId ? <ReceiptAllocation key={rowId} {...props} rowId={rowId} onPosted={corrected => {
      setRowId("");
      setPosted(corrected ? "Receipt allocation corrected." : "Rent receipt recorded.");
      resource.refresh();
    }} /> : null}
  </>;
}

function ReceiptAllocation({ operation, tenancy, importId, rowId, onPosted }: ReceiptProps & {
  readonly importId: string;
  readonly rowId: string;
  readonly onPosted: (corrected: boolean) => void;
}) {
  const scope = { tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision, importId, rowId };
  const load = useCallback(async (signal: AbortSignal) => registerObject(await operation("ledger.rent_receipt.options", {
    tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision, importId, rowId,
  }, { signal })), [operation, tenancy.id, tenancy.revision, importId, rowId]);
  const resource = useRegisterResource(load);
  const [matterId, setMatterId] = useState("");
  const [through, setThrough] = useState("");
  const [depositEvidence, setDepositEvidence] = useState<Row>();
  const [review, setReview] = useState<{ readonly proposalId: string; readonly preview: Row; readonly input: Row }>();
  const action = useRegisterMutation(operation);
  const data = resource.data;
  const held = data?.["receipt"] && registerObject(data["receipt"])["heldForAllocation"] === true;
  const correction = data?.["heldAllocation"] ? registerObject(data["heldAllocation"]) : null;
  const operationName = correction ? "ledger.rent_receipt.correct_held" : "ledger.rent_receipt.post";
  const deposit = data?.["deposit"] ? registerObject(data["deposit"]) : undefined;
  const depositCents = deposit?.["agreementAmountCents"];
  const transactionId = registerText(tenancy.data["lettingTransactionId"]);
  const canProtectDeposit = !correction && deposit && typeof depositCents === "number" && depositCents > 0
    && registerRecords(deposit["protectedAllocations"]).length === 0;
  const charges = data ? registerRecords(data["charges"]).map(registerObject)
    .filter(charge => typeof charge["outstandingCents"] === "number" && charge["outstandingCents"] > 0) : [];
  const throughIndex = charges.findIndex(charge => charge["id"] === through);
  return <section>
    {resource.loading ? <Status message="Checking the receipt and outstanding charges…" /> : null}
    {resource.failure ? <Status message={resource.failure} error /> : null}
    {canProtectDeposit && transactionId && !review ? <DepositEvidence operation={operation}
      transactionId={transactionId} depositCents={depositCents} selected={depositEvidence} setSelected={setDepositEvidence} /> : null}
    {data && !review ? <form onSubmit={event => {
      event.preventDefault();
      if (!matterId || throughIndex < 0) return;
      const fields = new FormData(event.currentTarget);
      const input = {
        ...scope, expectedRevision: data["revision"], matterId, chargeIds: charges.slice(0, throughIndex + 1).map(charge => charge["id"]),
        ...(correction ? { originalJournalId: correction["journalId"], correctionDate: formText(fields, "correctionDate"),
          reason: formText(fields, "reason") } : held ? { allocationDate: formText(fields, "allocationDate") } : {}),
        ...(canProtectDeposit && depositEvidence ? { protectedDeposit: { amountCents: depositCents, evidence: [depositEvidence] } } : {}),
      };
      action.run(operationName, () => input, response => {
        const result = registerObject(response);
        if (result["replayed"] === true && registerText(result["journalId"])) { onPosted(false); return; }
        const proposalId = registerText(result["proposalId"]);
        if (!proposalId) throw new Error("The CRM did not return an allocation proposal.");
        const preview = registerObject(result["preview"]);
        if (correction && (preview["externalMovementInitiated"] !== false || preview["originalJournalId"] !== correction["journalId"])) {
          throw new Error("The correction does not match the reviewed allocation.");
        }
        setReview({ proposalId, preview, input });
      }).catch(() => undefined);
    }}>
      <fieldset disabled={action.busy}>
        <legend>{correction ? "Correct a held receipt allocation" : "Apply the receipt to rent"}</legend>
        {correction ? <p>Original allocation date {registerText(correction["allocatedOn"])}. The original bank credit stays linked.</p> : null}
        <label>Landlord client matter <select required value={matterId} onChange={event => { setMatterId(event.target.value); }}>
          <option value="">Select a client matter</option>
          {registerRecords(data["matters"]).map(registerObject).map(matter => <option key={String(matter["id"])} value={String(matter["id"])}>
            {registerText(matter["reference"])}
          </option>)}
        </select></label>
        {correction ? <>
          <label>Correction date <input type="date" name="correctionDate" min={registerText(correction["allocatedOn"]) ?? undefined} required /></label>
          <label>Reason for correction <input name="reason" maxLength={500} required /></label>
        </> : held ? <label>Date entitlement was confirmed <input type="date" name="allocationDate" required /></label> : null}
        <label>Allocate from oldest through <select required value={through} onChange={event => { setThrough(event.target.value); }}>
          <option value="">Select the last period to include</option>
          {charges.map(charge => <option key={String(charge["id"])} value={String(charge["id"])}>
            {registerText(charge["periodStart"])} · {amount(charge["outstandingCents"])} outstanding
          </option>)}
        </select></label>
        <button type="submit" className="secondary">{correction ? "Review allocation correction" : "Review receipt allocation"}</button>
      </fieldset>
    </form> : null}
    {review ? <>
      <h3>{correction ? "Corrected allocation" : "Receipt allocation"} of {amount(review.preview["amountCents"])}</h3>
      <ul>{registerRecords(review.preview["charges"]).map(registerObject).map(charge => <li key={String(charge["chargeId"])}>
        {registerText(charge["periodStart"])} · {amount(charge["allocatedCents"])}
      </li>)}</ul>
      {review.preview["depositProtectionRecorded"] === true ? <p>Protected tenancy deposit: {amount(review.preview["protectedDepositCents"])}</p> : null}
      <p>Unallocated client money: {amount(review.preview["unallocatedRemainderCents"])}</p>
      {review.preview["reclassifiesHeldReceipt"] === true ? <p>This allocates cash already in the client bank account.</p> : null}
      {correction ? <p>The correction records a linked reversal and replacement of the allocation.</p> : null}
      <button type="button" disabled={action.busy} onClick={() => {
        action.run(operationName, () => ({ ...review.input, proposalId: review.proposalId }), response => {
          const result = registerObject(response);
          if (!registerText(result["journalId"]) || (correction && (!registerText(result["reversalJournalId"])
            || result["externalMovementInitiated"] !== false))) throw new Error("The CRM did not return the expected journal references.");
          onPosted(Boolean(correction));
        }).catch(() => undefined);
      }}>{correction ? "Record allocation correction" : "Post reviewed receipt"}</button>
      <button type="button" className="secondary" disabled={action.busy} onClick={() => {
        setReview(undefined);
        resource.refresh();
      }}>Return to allocation</button>
    </> : null}
    <Status message={action.failure ?? ""} error={Boolean(action.failure)} />
  </section>;
}

function DepositEvidence({ operation, transactionId, depositCents, selected, setSelected }: {
  readonly operation: PropertyRegisterClient;
  readonly transactionId: string;
  readonly depositCents: number;
  readonly selected: Row | undefined;
  readonly setSelected: (proof: Row | undefined) => void;
}) {
  const [open, setOpen] = useState(false);
  const load = useCallback(async (signal: AbortSignal) => {
    if (!open) return [];
    const result = registerObject(await operation("document.search", {
      ownerKind: "letting_transaction", ownerId: transactionId, classification: "generated_report", limit: 100,
    }, { signal }));
    return registerRecords(result["documents"]).map(registerObject).filter(document =>
      document["accessLevel"] === "accounting" && ["reviewed", "verified"].includes(registerText(document["verificationStatus"]) ?? ""));
  }, [open, operation, transactionId]);
  const files = useRegisterResource(load);
  const upload = useRegisterMutation(operation);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Protect the {amount(depositCents)} tenancy deposit</summary>
    <p>Use reviewed evidence that this transfer includes the exact deposit in the tenancy agreement.</p>
    {files.failure ? <Status message={files.failure} error /> : null}
    {open && files.loading ? <Status message="Loading deposit evidence…" /> : null}
    {open && files.data ? <label>Reviewed deposit evidence <select value={registerText(selected?.["documentId"]) ?? ""}
      onChange={event => {
        const document = files.data?.find(item => item["id"] === event.target.value);
        setSelected(document ? {
          source: "deposit_remittance_evidence", sourceRef: registerText(document["filename"]), digest: document["digest"],
          verified: true, documentId: document["id"], documentVersion: document["revision"],
        } : undefined);
      }}>
      <option value="">Leave any remainder unallocated</option>
      {files.data.map(document => <option key={String(document["id"])} value={String(document["id"])}>{registerText(document["filename"])}</option>)}
    </select></label> : null}
    {open ? <form onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      upload.run("document.create", async () => {
        const file = values.get("file");
        if (!(file instanceof File) || !formText(values, "reviewed")) throw new Error("Review and select the PDF deposit evidence.");
        return { ownerKind: "letting_transaction", ownerId: transactionId, classification: "generated_report",
          source: "deposit_remittance_evidence", verificationStatus: "reviewed", accessLevel: "accounting",
          filename: file.name, contentType: "application/pdf", contentBase64: await encodeSignedReport(file) };
      }, files.refresh).catch(() => undefined);
    }}>
      <label>Deposit evidence PDF <input type="file" name="file" accept=".pdf,application/pdf" required /></label>
      <label><input type="checkbox" name="reviewed" required />I verified that the evidence identifies the deposit in this transfer.</label>
      <Status message={upload.failure ?? ""} error={Boolean(upload.failure)} />
      <button type="submit" className="secondary" disabled={upload.busy}>File deposit evidence</button>
    </form> : null}
  </details>;
}
