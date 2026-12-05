import { useCallback, useState } from "react";
import { encodeSignedReport, registerObject, registerRecords, registerText, type PropertyRegisterClient, type RegisterRecord } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

type Row = ReturnType<typeof registerObject>;
const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });
const amount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) ? euro.format(value / 100) : "Unavailable";
const proofInput = (proof: Row) => ({ source: proof["source"], sourceRef: proof["sourceRef"], digest: proof["digest"],
  verified: true, documentId: proof["documentId"], documentVersion: proof["documentVersion"] });

interface DistributionProps {
  readonly operation: PropertyRegisterClient;
  readonly tenancy: RegisterRecord;
  readonly userId: string;
}

export function TenancyRentDistribution(props: DistributionProps) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Approve and record a rent distribution</summary>
    {open ? <DistributionWorkflow {...props} /> : null}
  </details>;
}

function DistributionWorkflow({ operation, tenancy, userId }: DistributionProps) {
  const load = useCallback(async (signal: AbortSignal) => registerObject(await operation("ledger.rent_distribution.options", {
    tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision,
  }, { signal })), [operation, tenancy.id, tenancy.revision]);
  const resource = useRegisterResource(load);
  const options = resource.data;
  const [matterId, setMatterId] = useState("");
  const [bankAccountId, setBankAccountId] = useState("");
  const [proofId, setProofId] = useState("");
  const prepare = useRegisterMutation(operation);
  const approve = useRegisterMutation(operation);
  const payment = useRegisterMutation(operation);
  const upload = useRegisterMutation(operation);
  const [prepared, setPrepared] = useState<Row>();
  const [approvalProposalId, setApprovalProposalId] = useState("");
  const [approvalReason, setApprovalReason] = useState("");
  const [approvalId, setApprovalId] = useState("");
  const [paymentDate, setPaymentDate] = useState("");
  const [paymentReference, setPaymentReference] = useState("");
  const [paymentProofId, setPaymentProofId] = useState("");
  const matters = options ? registerRecords(options["matters"]).map(registerObject) : [];
  const accounts = options ? registerRecords(options["bankAccounts"]).map(registerObject) : [];
  const authorityProofs = options ? registerRecords(options["authorisationEvidence"]).map(registerObject) : [];
  const paymentProofs = options ? registerRecords(options["paymentEvidence"]).map(registerObject) : [];
  const proposals = options ? registerRecords(options["approvalProposals"]).map(registerObject) : [];
  const approvals = options ? registerRecords(options["approvedDistributions"]).map(registerObject) : [];
  const taxTreatment = options ? registerObject(options["taxTreatment"] ?? {}) : {};

  return <section>
    <p>DSH records the approval and an external bank payment. It never sends money.</p>
    <p>Current release: one landlord and no fees or ownership split. A reviewed NLWT collection-agent treatment withholds 20%; chargeable-agent and tenant-direct cases stop for tax review.</p>
    {registerText(taxTreatment["regime"]) ? <p>Reviewed tax treatment: {registerText(taxTreatment["regime"])?.replaceAll("_", " ")}.</p> : null}
    {resource.loading ? <Status message="Loading distributable rent controls…" /> : null}
    {resource.failure ? <div><Status message={resource.failure} error />
      <button type="button" className="secondary" onClick={resource.refresh}>Retry distribution controls</button></div> : null}
    {options ? <>
      <form onSubmit={event => {
        event.preventDefault();
        const evidence = authorityProofs.find(item => item["documentId"] === proofId);
        if (!evidence || !matterId || !bankAccountId) return;
        prepare.run("ledger.rent_distribution.prepare", () => ({ expectedRevision: options["revision"],
          expectedTenancyRevision: tenancy.revision, tenancyId: tenancy.id, matterId, bankAccountId,
          policy: { feeCents: 0, ownershipShareBasisPoints: 10_000 },
          authorisationEvidence: proofInput(evidence),
        }), response => { setPrepared(registerObject(response)); resource.refresh(); }).catch(() => undefined);
      }}>
        <fieldset disabled={prepare.busy || matters.length === 0}>
          <legend>1. Prepare gross rent</legend>
          {matters.length === 0 ? <Status message="No eligible sole-landlord client matter is available." /> : null}
          <label>Landlord client matter <select required value={matterId} onChange={event => { setMatterId(event.target.value); }}>
            <option value="">Select a matter</option>{matters.map(item => <option key={String(item["id"])} value={String(item["id"])}>{registerText(item["reference"])}</option>)}
          </select></label>
          <label>Client bank account <select required value={bankAccountId} onChange={event => { setBankAccountId(event.target.value); }}>
            <option value="">Select an account</option>{accounts.map(item => <option key={String(item["id"])} value={String(item["id"])}>{registerText(item["name"])}</option>)}
          </select></label>
          <label>Reviewed management authority <select required value={proofId} onChange={event => { setProofId(event.target.value); }}>
            <option value="">Select reviewed accounting evidence</option>{authorityProofs.map(item => <option key={String(item["documentId"])} value={String(item["documentId"])}>{registerText(item["filename"])}</option>)}
          </select></label>
          <button type="submit" className="secondary">Prepare distribution</button>
        </fieldset>
      </form>
      {prepared ? <div>
        <h3>Prepared net payment: {amount(registerObject(prepared["preview"])["amountCents"])}</h3>
        <p>Gross rent {amount(registerObject(prepared["preview"])["grossAmountCents"])} · withholding {amount(registerObject(prepared["preview"])["withholdingCents"])}.</p>
        {registerText(registerObject(prepared["preview"])["withholdingPaymentDate"]) ? <p>
          NLWT payment date: {registerText(registerObject(prepared["preview"])["withholdingPaymentDate"])} (the exact rent receipt date, not the later landlord payout date).
        </p> : null}
        <p>Prepared by {userId}. A different administrator must approve proposal {registerText(prepared["proposalId"])}.</p>
      </div> : null}
      <form onSubmit={event => {
        event.preventDefault();
        if (!approvalProposalId || !approvalReason) return;
        approve.run("ledger.rent_distribution.approve", () => ({ expectedRevision: options["revision"],
          proposalId: approvalProposalId, reason: approvalReason }), resource.refresh).catch(() => undefined);
      }}>
        <fieldset disabled={approve.busy || proposals.length === 0}>
          <legend>2. Independent approval</legend>
          {proposals.length === 0 ? <Status message="No distribution prepared by another administrator is awaiting your approval." /> : null}
          <label>Prepared distribution <select required value={approvalProposalId} onChange={event => { setApprovalProposalId(event.target.value); }}>
            <option value="">Select another staff member&apos;s proposal</option>{proposals.map(item => <option key={String(item["proposalId"])} value={String(item["proposalId"])}>
              {amount(item["amountCents"])} net from {amount(item["grossAmountCents"])} gross · prepared by {registerText(item["preparedBy"])}
            </option>)}</select></label>
          <label>Approval reason <textarea required value={approvalReason} onChange={event => { setApprovalReason(event.target.value); }} /></label>
          <button type="submit">Approve exact distribution</button>
        </fieldset>
      </form>
      <form onSubmit={event => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        const ownerId = formText(values, "matterId");
        upload.run("document.create", async () => {
          const file = values.get("file");
          if (!(file instanceof File) || !ownerId || !formText(values, "reviewed")) throw new Error("Select the matter and review the external payment PDF.");
          return { ownerKind: "client_matter", ownerId, classification: "generated_report", source: "external_bank_payment_confirmation",
            verificationStatus: "reviewed", accessLevel: "accounting", filename: file.name, contentType: "application/pdf",
            contentBase64: await encodeSignedReport(file) };
        }, resource.refresh).catch(() => undefined);
      }}>
        <fieldset disabled={upload.busy || approvals.length === 0}>
          <legend>External bank confirmation</legend>
          <label>Approved matter <select name="matterId" required defaultValue=""><option value="">Select a matter</option>
            {approvals.map(item => <option key={String(item["approvalId"])} value={String(item["matterId"])}>{amount(item["amountCents"])} · {registerText(item["matterId"])}</option>)}
          </select></label>
          <label>Bank confirmation PDF <input type="file" name="file" accept=".pdf,application/pdf" required /></label>
          <label><input type="checkbox" name="reviewed" required />I verified this records an external payment already executed in the bank.</label>
          <button type="submit" className="secondary">File payment confirmation</button>
        </fieldset>
      </form>
      <form onSubmit={event => {
        event.preventDefault();
        const proof = paymentProofs.find(item => item["documentId"] === paymentProofId);
        if (!approvalId || !paymentDate || !paymentReference || !proof) return;
        payment.run("ledger.rent_distribution.payment.record", () => ({ expectedRevision: options["revision"], approvalId,
          paymentDate, externalPaymentReference: paymentReference, evidence: proofInput(proof) }), resource.refresh).catch(() => undefined);
      }}>
        <fieldset disabled={payment.busy || approvals.length === 0}>
          <legend>3. Record the external payment</legend>
          <label>Approved distribution <select required value={approvalId} onChange={event => { setApprovalId(event.target.value); }}>
            <option value="">Select an approval</option>{approvals.map(item => <option key={String(item["approvalId"])} value={String(item["approvalId"])}>
              {amount(item["amountCents"])} net · {amount(item["withholdingCents"])} withholding · approved by {registerText(item["approvedBy"])}
            </option>)}</select></label>
          <label>Payment date <input type="date" required value={paymentDate} onChange={event => { setPaymentDate(event.target.value); }} /></label>
          <label>External bank reference <input required value={paymentReference} onChange={event => { setPaymentReference(event.target.value); }} /></label>
          <label>Reviewed payment confirmation <select required value={paymentProofId} onChange={event => { setPaymentProofId(event.target.value); }}>
            <option value="">Select evidence</option>{paymentProofs.map(item => <option key={String(item["documentId"])} value={String(item["documentId"])}>{registerText(item["filename"])}</option>)}
          </select></label>
          <button type="submit">Record external payment</button>
        </fieldset>
      </form>
      <PaymentReconciliation operation={operation} revision={Number(options["revision"])}
        payments={registerRecords(options["unreconciledPayments"]).map(registerObject)} refresh={resource.refresh} />
    </> : null}
    {[prepare.failure, approve.failure, upload.failure, payment.failure].filter(Boolean).map((failure, index) =>
      <Status key={index} message={failure ?? ""} error />)}
  </section>;
}

function PaymentReconciliation({ operation, revision, payments, refresh }: {
  readonly operation: PropertyRegisterClient; readonly revision: number; readonly payments: readonly Row[]; readonly refresh: () => void;
}) {
  const [paymentJournalId, setPaymentJournalId] = useState("");
  const [importId, setImportId] = useState("");
  const [rowId, setRowId] = useState("");
  const [review, setReview] = useState<Row>();
  const action = useRegisterMutation(operation);
  const load = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("ledger.statement.review_queue", { summaryOnly: !importId, ...(importId ? { importId } : { reviewStatus: "approved" }) }, { signal }));
    return registerRecords(result["imports"]).map(registerObject).filter(item => item["review_status"] === "approved");
  }, [importId, operation]);
  const statements = useRegisterResource(load);
  const selected = statements.data?.find(item => item["id"] === importId);
  const debitRows = selected ? registerRecords(selected["rows"]).map(registerObject).filter(row => row["review_status"] === "approved"
    && !row["posted_journal_id"] && !row["unallocated_reason"] && typeof row["debit_cents"] === "number" && row["debit_cents"] > 0) : [];
  return <form onSubmit={event => {
    event.preventDefault();
    if (!paymentJournalId || !importId || !rowId) return;
    const base = { expectedRevision: revision, paymentJournalId, importId, rowId };
    action.run("ledger.rent_distribution.payment.reconcile", () => review ? { ...base, proposalId: review["proposalId"] } : base,
      response => { const result = registerObject(response); if (review) { setReview(undefined); refresh(); } else setReview(result); }).catch(() => undefined);
  }}>
    <fieldset disabled={action.busy || payments.length === 0}>
      <legend>4. Reconcile the bank statement</legend>
      {payments.length === 0 ? <Status message="No recorded external payment is waiting for a statement line." /> : null}
      <label>Recorded payment <select required value={paymentJournalId} onChange={event => { setPaymentJournalId(event.target.value); setReview(undefined); }}>
        <option value="">Select a payment</option>{payments.map(item => <option key={String(item["paymentJournalId"])} value={String(item["paymentJournalId"])}>{amount(item["amountCents"])} · {registerText(item["paymentDate"])}</option>)}
      </select></label>
      <label>Reviewed statement <select required value={importId} onChange={event => { setImportId(event.target.value); setRowId(""); setReview(undefined); }}>
        <option value="">Select a statement</option>{statements.data?.map(item => <option key={String(item["id"])} value={String(item["id"])}>{registerText(item["source_ref"])}</option>)}
      </select></label>
      {importId ? <label>Approved debit <select required value={rowId} onChange={event => { setRowId(event.target.value); setReview(undefined); }}>
        <option value="">Select the matching bank debit</option>{debitRows.map(item => <option key={String(item["id"])} value={String(item["id"])}>{registerText(item["transaction_date"])} · {amount(item["debit_cents"])} · {registerText(item["description"])}</option>)}
      </select></label> : null}
      <button type="submit">{review ? "Confirm statement match" : "Review statement match"}</button>
    </fieldset>
    <Status message={action.failure ?? ""} error={Boolean(action.failure)} />
  </form>;
}
