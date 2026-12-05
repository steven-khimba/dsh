import { useCallback, useMemo, useState } from "react";
import { encodeSignedReport, registerObject, registerRecords, registerText, type PropertyRegisterClient, type RegisterRecord } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

type Row = ReturnType<typeof registerObject>;
type Props = { readonly operation: PropertyRegisterClient; readonly tenancy: RegisterRecord };
const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });
const amount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) ? euro.format(value / 100) : "Unavailable";
const evidenceInput = (proof: Row) => ({ source: "reviewed landlord tax evidence", sourceRef: proof["filename"],
  digest: proof["digest"], verified: true, documentId: proof["documentId"], documentVersion: proof["documentVersion"] });

export function TenancyNlwt(props: Props) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Review landlord tax and NLWT</summary>
    {open ? <NlwtWorkflow {...props} /> : null}
  </details>;
}

function NlwtWorkflow({ operation, tenancy }: Props) {
  const scope = useMemo(() => ({ tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision }), [tenancy.id, tenancy.revision]);
  const loadTreatment = useCallback(async (signal: AbortSignal) => registerObject(await operation("ledger.nlwt.options", scope, { signal })),
    [operation, scope]);
  const loadRemittance = useCallback(async (signal: AbortSignal) => registerObject(await operation("ledger.nlwt.remittance.options", scope, { signal })),
    [operation, scope]);
  const treatment = useRegisterResource(loadTreatment);
  const remittance = useRegisterResource(loadRemittance);
  const upload = useRegisterMutation(operation);
  const review = useRegisterMutation(operation);
  const remit = useRegisterMutation(operation);
  const reconcile = useRegisterMutation(operation);
  const [regime, setRegime] = useState("resident_landlord");
  const [reviewProposal, setReviewProposal] = useState<Row>();
  const [remittanceProposal, setRemittanceProposal] = useState<Row>();
  const [saved, setSaved] = useState("");
  const treatmentData = treatment.data;
  const remittanceData = remittance.data;
  const evidence = treatmentData ? registerRecords(treatmentData["evidenceDocuments"]).map(registerObject) : [];
  const acknowledgements = remittanceData ? registerRecords(remittanceData["acknowledgementDocuments"]).map(registerObject) : [];
  const withholdings = remittanceData ? registerRecords(remittanceData["outstandingWithholdings"]).map(registerObject) : [];
  const remittances = remittanceData ? registerRecords(remittanceData["unreconciledRemittances"]).map(registerObject) : [];
  const lettingTransactionId = registerText(tenancy.data["lettingTransactionId"]);
  const refresh = () => { treatment.refresh(); remittance.refresh(); };

  return <section>
    <p>Record the reviewed Irish tax treatment. DSH does not infer residency, submit a Rental Notification or move money.</p>
    <p>For NLWT collection-agent treatment, DSH withholds exactly 20% of gross rent and holds it for Revenue. Chargeable-agent and tenant-direct cases stop before distribution.</p>
    <Status message={saved} />
    {treatment.loading || remittance.loading ? <Status message="Loading landlord tax controls…" /> : null}
    {treatment.failure ? <Status message={treatment.failure} error /> : null}
    {remittance.failure ? <Status message={remittance.failure} error /> : null}
    {treatmentData ? <>
      <CurrentTreatment treatment={registerObject(treatmentData["treatment"] ?? {})} />
      <form onSubmit={event => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        const selected = evidence.find(item => item["documentId"] === formText(values, "evidence"));
        if (!selected) return;
        const taxType = regime === "resident_landlord" ? null : formText(values, "taxType");
        const base = { ...scope, expectedRevision: treatmentData["revision"], regime,
          effectiveFrom: formText(values, "effectiveFrom"), taxType, evidence: evidenceInput(selected),
          reason: formText(values, "reason") };
        review.run("ledger.nlwt.treatment.review", () => reviewProposal ? { ...base,
          proposalId: reviewProposal["proposalId"] } : base, response => {
          const result = registerObject(response);
          if (reviewProposal) { setReviewProposal(undefined); setSaved("Landlord tax treatment recorded."); refresh(); }
          else setReviewProposal(result);
        }).catch(() => undefined);
      }}>
        <fieldset disabled={review.busy || evidence.length === 0}>
          <legend>1. Review the tax regime</legend>
          {evidence.length === 0 ? <Status message="Upload and review tax-treatment evidence for the letting transaction first." /> : null}
          <label>Reviewed regime <select name="regime" required value={regime} onChange={event => { setRegime(event.target.value); setReviewProposal(undefined); }}>
            <option value="resident_landlord">Resident landlord — NLWT not applicable</option>
            <option value="nlwt_collection_agent">NLWT collection agent — withhold and remit 20%</option>
            <option value="chargeable_collection_agent">Chargeable collection agent — no NLWT deduction</option>
            <option value="tenant_direct">Tenant or direct payer handles NLWT</option>
          </select></label>
          {regime !== "resident_landlord" ? <label>Reviewed Revenue tax type <select name="taxType" required defaultValue="">
            <option value="">Select the evidenced tax type</option><option value="income_tax">Income Tax</option>
            <option value="corporation_tax">Corporation Tax</option><option value="value_added_tax">VAT identifier</option>
          </select></label> : null}
          <label>Effective from <input name="effectiveFrom" type="date" required /></label>
          <label>Reviewed accounting evidence <select name="evidence" required defaultValue="">
            <option value="">Select evidence</option>{evidence.map(item => <option key={String(item["documentId"])} value={String(item["documentId"])}>{registerText(item["filename"])}</option>)}
          </select></label>
          <label>Review reason <textarea name="reason" maxLength={1000} required /></label>
          <button type="submit">{reviewProposal ? "Confirm reviewed treatment" : "Review treatment"}</button>
          {reviewProposal ? <p>This records the treatment only. It does not contact Revenue or move money.</p> : null}
        </fieldset>
      </form>
      <EvidenceUpload operation={operation} ownerId={lettingTransactionId} busy={upload.busy} onSaved={refresh} />
    </> : null}
    {remittanceData ? <>
      <form onSubmit={event => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        const proof = acknowledgements.find(item => item["documentId"] === formText(values, "acknowledgement"));
        if (!proof) return;
        const base = { ...scope, expectedRevision: remittanceData["revision"],
          withholdingJournalId: formText(values, "withholding"), paymentDate: formText(values, "paymentDate"),
          revenueReference: formText(values, "revenueReference"), acknowledgement: evidenceInput(proof) };
        remit.run("ledger.nlwt.remittance.record", () => remittanceProposal ? { ...base,
          proposalId: remittanceProposal["proposalId"] } : base, response => {
          const result = registerObject(response);
          if (remittanceProposal) { setRemittanceProposal(undefined); setSaved("External NLWT remittance recorded."); refresh(); }
          else setRemittanceProposal(result);
        }).catch(() => undefined);
      }}>
        <fieldset disabled={remit.busy || withholdings.length === 0}>
          <legend>2. Record the Revenue remittance</legend>
          {withholdings.length === 0 ? <Status message="No outstanding NLWT withholding is ready for remittance." /> : null}
          <label>Withholding liability <select name="withholding" required defaultValue="">
            <option value="">Select withholding</option>{withholdings.map(item => <option key={String(item["withholdingJournalId"])} value={String(item["withholdingJournalId"])}>
              {amount(item["amountCents"])} from {amount(item["grossRentCents"])} gross rent · {registerText(item["withholdingDate"])}
              {registerText(item["remittanceDueBy"]) ? ` · Revenue due by ${registerText(item["remittanceDueBy"]) ?? ""}` : ""}
            </option>)}</select></label>
          <label>Revenue payment date <input name="paymentDate" type="date" required /></label>
          <label>Rental Notification or Revenue reference <input name="revenueReference" maxLength={200} required /></label>
          <label>Reviewed Revenue acknowledgement <select name="acknowledgement" required defaultValue="">
            <option value="">Select acknowledgement</option>{acknowledgements.map(item => <option key={String(item["documentId"])} value={String(item["documentId"])}>{registerText(item["filename"])}</option>)}
          </select></label>
          <button type="submit">{remittanceProposal ? "Confirm recorded remittance" : "Review recorded remittance"}</button>
          {remittanceProposal ? <p>No payment is sent. Confirm only after the external Revenue remittance has occurred.</p> : null}
        </fieldset>
      </form>
      <RemittanceReconciliation revision={Number(remittanceData["revision"])}
        remittances={remittances} busy={reconcile.busy} failure={reconcile.failure} run={reconcile.run} onSaved={() => {
          setSaved("NLWT remittance matched to the bank statement."); refresh();
        }} />
    </> : null}
    {[upload.failure, review.failure, remit.failure].filter(Boolean).map((failure, index) => <Status key={index} message={failure ?? ""} error />)}
  </section>;
}

function CurrentTreatment({ treatment }: { readonly treatment: Row }) {
  const regime = registerText(treatment["regime"]);
  if (!regime) return <Status message="No reviewed landlord tax treatment is recorded." />;
  return <p>Current reviewed treatment: <strong>{regime.replaceAll("_", " ")}</strong> · effective {registerText(treatment["effectiveFrom"])}.</p>;
}

function EvidenceUpload({ operation, ownerId, busy, onSaved }: {
  readonly operation: PropertyRegisterClient; readonly ownerId: string | null | undefined; readonly busy: boolean; readonly onSaved: () => void;
}) {
  const upload = useRegisterMutation(operation);
  return <form onSubmit={event => {
    event.preventDefault();
    const values = new FormData(event.currentTarget), file = values.get("file");
    if (!(file instanceof File) || !ownerId || !formText(values, "reviewed")) return;
    upload.run("document.create", async () => ({ ownerKind: "letting_transaction", ownerId,
      classification: "generated_report", source: "reviewed_landlord_tax_evidence", verificationStatus: "reviewed",
      accessLevel: "accounting", filename: file.name, contentType: "application/pdf", contentBase64: await encodeSignedReport(file) }),
    onSaved).catch(() => undefined);
  }}>
    <fieldset disabled={busy || upload.busy || !ownerId}>
      <legend>Tax or Revenue evidence</legend>
      <label>Accounting PDF <input name="file" type="file" accept=".pdf,application/pdf" required /></label>
      <label><input name="reviewed" type="checkbox" required />I reviewed this document against the exact landlord and letting.</label>
      <button type="submit" className="secondary">File reviewed evidence</button>
    </fieldset>
    <Status message={upload.failure ?? ""} error={Boolean(upload.failure)} />
  </form>;
}

function RemittanceReconciliation({ revision, remittances, busy, failure, run, onSaved }: {
  readonly revision: number; readonly remittances: readonly Row[]; readonly busy: boolean; readonly failure: string | undefined;
  readonly run: ReturnType<typeof useRegisterMutation>["run"]; readonly onSaved: () => void;
}) {
  const [selected, setSelected] = useState("");
  const [rowId, setRowId] = useState("");
  const [proposal, setProposal] = useState<Row>();
  const remittance = remittances.find(item => item["remittanceJournalId"] === selected);
  const rows = remittance ? registerRecords(remittance["debitRows"]).map(registerObject) : [];
  return <form onSubmit={event => {
    event.preventDefault();
    const row = rows.find(item => item["rowId"] === rowId);
    if (!remittance || !row) return;
    const base = { expectedRevision: revision, remittanceJournalId: selected, importId: row["importId"], rowId };
    run("ledger.nlwt.remittance.reconcile", () => proposal ? { ...base, proposalId: proposal["proposalId"] } : base,
      response => { const result = registerObject(response); if (proposal) { setProposal(undefined); setSelected(""); setRowId(""); onSaved(); } else setProposal(result); })
      .catch(() => undefined);
  }}>
    <fieldset disabled={busy || remittances.length === 0}>
      <legend>3. Reconcile the Revenue bank debit</legend>
      {remittances.length === 0 ? <Status message="No recorded NLWT remittance is waiting for a bank row." /> : null}
      <label>Recorded remittance <select required value={selected} onChange={event => { setSelected(event.target.value); setRowId(""); setProposal(undefined); }}>
        <option value="">Select remittance</option>{remittances.map(item => <option key={String(item["remittanceJournalId"])} value={String(item["remittanceJournalId"])}>
          {amount(item["amountCents"])} · {registerText(item["paymentDate"])} · {registerText(item["revenueReference"])}
        </option>)}</select></label>
      {selected ? <label>Exact approved bank debit <select required value={rowId} onChange={event => { setRowId(event.target.value); setProposal(undefined); }}>
        <option value="">Select matching debit</option>{rows.map(item => <option key={String(item["rowId"])} value={String(item["rowId"])}>
          {registerText(item["transactionDate"])} · {amount(item["amountCents"])} · {registerText(item["description"])}
        </option>)}</select></label> : null}
      <button type="submit">{proposal ? "Confirm statement match" : "Review statement match"}</button>
    </fieldset>
    <Status message={failure ?? ""} error={Boolean(failure)} />
  </form>;
}
