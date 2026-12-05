import { useCallback, useState } from "react";
import { encodeSignedReport, registerObject, registerRecords, registerText, type PropertyRegisterClient,
  type RegisterRecord } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

type Props = { readonly operation: PropertyRegisterClient; readonly tenancy: RegisterRecord };
type Row = ReturnType<typeof registerObject>;
const source = "protected_deposit_refund";
const command = "ledger.protected_deposit.refund";
const declaration = "I verified the full deposit was refunded to the entitled tenant and matched the external payment to this debit.";
const eur = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });
const money = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) ? eur.format(value / 100) : "Unavailable";

export function TenancyDepositRefund(props: Props) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Record a protected deposit refund</summary>
    {open ? <Refund {...props} /> : null}
  </details>;
}

function Refund({ operation, tenancy }: Props) {
  const [afterRowId, setAfterRowId] = useState<string>();
  const [proofId, setProofId] = useState("");
  const [review, setReview] = useState<{ readonly proposalId: string; readonly input: Row; readonly preview: Row }>();
  const refund = useRegisterMutation(operation);
  const upload = useRegisterMutation(operation);
  const lettingId = registerText(tenancy.data["lettingTransactionId"]);
  const load = useCallback(async (signal: AbortSignal) => registerObject(await operation(command + ".options", {
    tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision, ...(afterRowId ? { afterRowId } : {}),
  }, { signal })), [operation, tenancy.id, tenancy.revision, afterRowId]);
  const data = useRegisterResource(load);
  const refunded = Boolean(data.data?.["refundJournalId"]);
  const readEvidence = useCallback(async (signal: AbortSignal) => {
    if (!lettingId || refunded) return [];
    const response = registerObject(await operation("document.search", {
      ownerKind: "letting_transaction", ownerId: lettingId, classification: "generated_report", limit: 100,
    }, { signal }));
    return registerRecords(response["documents"]).map(registerObject).filter(file => file["source"] === source
      && file["accessLevel"] === "accounting" && ["reviewed", "verified"].includes(registerText(file["verificationStatus"]) ?? ""));
  }, [operation, lettingId, refunded]);
  const proofs = useRegisterResource(readEvidence);
  const options = data.data;
  const debits = options && !refunded ? registerRecords(options["debitRows"]).map(registerObject) : [];
  const next = registerText(options?.["nextAfterRowId"]);
  return <section>
    <p>Match a full refund already made to the tenant. Refer partial or split refunds for review.</p>
    {data.loading ? <Status message="Checking the protected deposit and approved bank debits…" /> : null}
    {data.failure ? <Status message={data.failure} error /> : null}
    {refunded ? <Status message={`Protected deposit refund recorded on ${registerText(options?.["refundedOn"]) ?? "the reviewed bank date"}.`} /> : null}
    {options && !refunded && debits.length === 0 ? <Status message="No approved bank debit matches the full protected deposit on this page." /> : null}
    {options && !refunded && !review && lettingId && debits.length > 0 ? <>
      <form onSubmit={event => {
        event.preventDefault();
        const form = event.currentTarget;
        const file = new FormData(form).get("evidence");
        upload.run("document.create", async () => {
          if (!(file instanceof File)) throw new Error("Choose reviewed refund evidence in PDF format.");
          return { ownerKind: "letting_transaction", ownerId: lettingId, classification: "generated_report", source,
            verificationStatus: "reviewed", accessLevel: "accounting", filename: file.name,
            contentType: "application/pdf", contentBase64: await encodeSignedReport(file) };
        }, () => { form.reset(); proofs.refresh(); }).catch(() => undefined);
      }}>
        <label>Reviewed refund evidence PDF <input name="evidence" type="file" accept=".pdf,application/pdf" required /></label>
        <label><input type="checkbox" required />I checked that this evidence identifies the payment to the entitled tenant.</label>
        <button type="submit" className="secondary" disabled={upload.busy}>File deposit refund evidence</button>
      </form>
      {proofs.data?.length ? <form onSubmit={event => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        const bank = debits.find(row => row["rowId"] === formText(values, "rowId"));
        const proof = proofs.data?.find(row => row["id"] === proofId);
        if (!bank || !proof) return;
        const input = { tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision, expectedRevision: options["revision"],
          receiptJournalId: options["receiptJournalId"], importId: bank["importId"], rowId: bank["rowId"], declaration,
          proof: { documentId: proof["id"], documentVersion: proof["revision"], digest: proof["digest"] } };
        refund.run(command, () => input, response => {
          const result = registerObject(response), preview = registerObject(result["preview"]);
          const proposalId = registerText(result["proposalId"]);
          if (!proposalId || preview["externalMovementInitiated"] !== false || preview["receiptJournalId"] !== options["receiptJournalId"]
            || preview["transactionDate"] !== bank["transactionDate"] || preview["amountCents"] !== bank["amountCents"]) {
            throw new Error("The refund preview differs from the selected bank debit.");
          }
          setReview({ proposalId, input, preview });
        }).catch(() => undefined);
      }}>
        <fieldset disabled={refund.busy}>
          <legend>Review full deposit refund</legend>
          <label>Later approved bank debit <select name="rowId" required>
            <option value="">Select the refund debit</option>
            {debits.map(row => <option key={String(row["rowId"])} value={String(row["rowId"])}>
              {registerText(row["transactionDate"])} · {money(row["amountCents"])} · {registerText(row["description"])} · {registerText(row["sourceRef"])}
            </option>)}
          </select></label>
          <label>Reviewed refund evidence <select value={proofId} onChange={event => { setProofId(event.currentTarget.value); }} required>
            <option value="">Select the refund evidence</option>
            {proofs.data.map(file => <option key={String(file["id"])} value={String(file["id"])}>{registerText(file["filename"])}</option>)}
          </select></label>
          <label><input type="checkbox" required />{declaration}</label>
          <button type="submit" className="secondary">Review deposit refund</button>
        </fieldset>
      </form> : null}
    </> : null}
    {!review && afterRowId ? <button className="secondary" type="button" onClick={() => { setAfterRowId(undefined); }}>First eligible debits</button> : null}
    {!review && next ? <button className="secondary" type="button" onClick={() => { setAfterRowId(next); }}>More eligible debits</button> : null}
    {review ? <>
      <h3>Refund of {money(review.preview["amountCents"])}</h3>
      <p>Bank debit dated {registerText(review.preview["transactionDate"])}. The original rent allocation stays in place.</p>
      <button type="button" disabled={refund.busy} onClick={() => {
        refund.run(command, () => ({ ...review.input, proposalId: review.proposalId }), response => {
          const result = registerObject(response);
          if (!registerText(result["journalId"]) || result["externalMovementInitiated"] !== false) throw new Error("The CRM did not confirm the refund.");
          setReview(undefined);
          data.refresh();
        }).catch(() => undefined);
      }}>Record reviewed deposit refund</button>
    </> : null}
    {review || data.failure ? <button type="button" className="secondary" disabled={refund.busy} onClick={() => {
      setReview(undefined);
      data.refresh();
    }}>Reload refund options</button> : null}
    <Status message={refund.failure ?? upload.failure ?? proofs.failure ?? ""} error={Boolean(refund.failure || upload.failure || proofs.failure)} />
  </section>;
}
