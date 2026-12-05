import { useCallback, useState } from "react";
import { registerObject, registerRecords, registerText, type PropertyRegisterClient, type RegisterRecord } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

type Props = { readonly operation: PropertyRegisterClient; readonly tenancy: RegisterRecord };
type Row = ReturnType<typeof registerObject>;
const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });

function amount(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) ? euro.format(value / 100) : "Unavailable";
}

export function TenancyBankReturns(props: Props) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Record a bank return</summary>
    {open ? <BankReturns {...props} /> : null}
  </details>;
}

function BankReturns({ operation, tenancy }: Props) {
  const [before, setBefore] = useState<Row>();
  const [selected, setSelected] = useState("");
  const [saved, setSaved] = useState("");
  const load = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("ledger.rent_return.journals", {
      tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision, ...(before ? { before } : {}),
    }, { signal }));
    return { entries: registerRecords(result["entries"]).map(registerObject),
      next: result["next"] ? registerObject(result["next"]) : undefined };
  }, [before, operation, tenancy.id, tenancy.revision]);
  const resource = useRegisterResource(load);
  const entry = resource.data?.entries.find(row => row["journalId"] === selected);
  return <section>
    <p>Match a returned transfer to its original reconciled posting and the later approved bank row.</p>
    <Status message={saved} />
    {resource.loading ? <Status message="Loading original bank movements…" /> : null}
    {resource.failure ? <Status message={resource.failure} error /> : null}
    {resource.data?.entries.length ? <label>Original bank movement <select value={selected} onChange={event => { setSelected(event.target.value); setSaved(""); }}>
      <option value="">Select an original movement</option>
      {resource.data.entries.map(row => {
        const id = registerText(row["journalId"]);
        if (!id) return null;
        return <option key={id} value={id}>{row["kind"] === "receipt" ? "Rent receipt" : "Landlord payment"} · {amount(row["amountCents"])}
          {" · "}{registerText(row["date"])}{" · "}{registerText(row["sourceRef"])}</option>;
      })}
    </select></label> : resource.data ? <Status message="No original reconciled movements are available on this page." /> : null}
    {entry ? <BankReturnMatch key={selected} operation={operation} tenancy={tenancy} journalId={selected}
      kind={entry["kind"] === "receipt" ? "rent_receipt" : "rent_distribution"} onSaved={() => {
        setSelected("");
        setSaved("Bank return recorded.");
        resource.refresh();
      }} /> : null}
    {before ? <button className="secondary" type="button" onClick={() => { setBefore(undefined); setSelected(""); }}>Most recent movements</button> : null}
    {resource.data?.next ? <button className="secondary" type="button" onClick={() => {
      setBefore(resource.data?.next); setSelected("");
    }}>Older movements</button> : null}
  </section>;
}

export function BankReturnMatch({ operation, tenancy, journalId, kind, onSaved }: {
  readonly operation: PropertyRegisterClient; readonly tenancy?: RegisterRecord; readonly journalId: string;
  readonly kind: "rent_receipt" | "rent_distribution" | "client_receipt"; readonly onSaved: () => void;
}) {
  const journalField = kind === "client_receipt" ? "heldJournalId" : kind === "rent_receipt" ? "receiptJournalId" : "distributionJournalId";
  const rowField = kind === "rent_distribution" ? "creditRows" : "debitRows";
  const [afterRowId, setAfterRowId] = useState<string>();
  const tenancyId = tenancy?.id, tenancyRevision = tenancy?.revision;
  const load = useCallback(async (signal: AbortSignal) => registerObject(await operation(`ledger.${kind}.return.options`, {
    ...(tenancyId ? { tenancyId, expectedTenancyRevision: tenancyRevision } : {}), [journalField]: journalId,
    ...(afterRowId ? { afterRowId } : {}),
  }, { signal })), [operation, kind, tenancyId, tenancyRevision, journalField, journalId, afterRowId]);
  const resource = useRegisterResource(load);
  const mutation = useRegisterMutation(operation);
  const [proposal, setProposal] = useState<{ readonly proposalId: string; readonly input: Row; readonly bankRow: Row }>();
  const data = resource.data;
  const matching = data ? registerRecords(data[rowField]).map(registerObject) : [];
  const nextAfterRowId = registerText(data?.["nextAfterRowId"]);
  return <>
    {resource.loading ? <Status message="Checking eligible later bank rows…" /> : null}
    {resource.failure ? <Status message={resource.failure} error /> : null}
    {data && matching.length === 0 ? <Status message="No approved later bank row matches the original transfer." /> : null}
    {matching.length && !proposal && data ? <form onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const bankRow = matching.find(row => row["rowId"] === formText(values, "row"));
      if (!bankRow) return;
      const input = { ...(tenancyId ? { tenancyId, expectedTenancyRevision: tenancyRevision } : {}), [journalField]: journalId,
        expectedRevision: data["revision"], importId: bankRow["importId"], rowId: bankRow["rowId"], reason: formText(values, "reason") };
      mutation.run(`ledger.${kind}.return`, () => input, value => {
        const result = registerObject(value);
        const proposalId = registerText(result["proposalId"]), preview = registerObject(result["preview"]);
        if (!proposalId || preview["externalMovementInitiated"] !== false || preview["transactionDate"] !== bankRow["transactionDate"] ||
          preview["amountCents"] !== bankRow["amountCents"] || preview[journalField] !== journalId) {
          throw new Error("The returned ledger preview differs from the selected bank row.");
        }
        setProposal({ proposalId, input, bankRow });
      }).catch(() => undefined);
    }}>
      <fieldset disabled={mutation.busy}>
        <legend>Match the return</legend>
        <label>Later approved bank row <select name="row" required>
          <option value="">Select the bank {kind === "rent_distribution" ? "credit" : "debit"}</option>
          {matching.map(row => {
            const id = registerText(row["rowId"]);
            return id ? <option value={id} key={id}>{registerText(row["transactionDate"])} · {amount(row["amountCents"])}
              {" · "}{registerText(row["description"])}{" · "}{registerText(row["sourceRef"])}</option> : null;
          })}
        </select></label>
        <label>Reason for return <input name="reason" maxLength={1000} required /></label>
        <button type="submit" className="secondary">Review bank return</button>
      </fieldset>
    </form> : null}
    {!proposal && afterRowId ? <button className="secondary" type="button" disabled={mutation.busy}
      onClick={() => { setAfterRowId(undefined); }}>First bank rows</button> : null}
    {!proposal && nextAfterRowId ? <button className="secondary" type="button" disabled={mutation.busy}
      onClick={() => { setAfterRowId(nextAfterRowId); }}>More bank rows</button> : null}
    {proposal ? <section>
      <h3>Return preview</h3>
      <p>{amount(proposal.bankRow["amountCents"])} · {registerText(proposal.bankRow["transactionDate"])} · {registerText(proposal.bankRow["description"])}</p>
      <button type="button" disabled={mutation.busy} onClick={() => {
        mutation.run(`ledger.${kind}.return`, () => ({ ...proposal.input, proposalId: proposal.proposalId }), value => {
          const result = registerObject(value);
          if (!registerText(result["reversalJournalId"]) || result["externalMovementInitiated"] !== false) {
            throw new Error("The CRM did not confirm the bank return.");
          }
          onSaved();
        }).catch(() => undefined);
      }}>Record reviewed bank return</button>
    </section> : null}
    {(proposal || resource.failure || mutation.failure) ? <button type="button" className="secondary" disabled={mutation.busy} onClick={() => {
      setProposal(undefined);
      resource.refresh();
    }}>Reload bank return</button> : null}
    <Status message={mutation.failure ?? ""} error={Boolean(mutation.failure)} />
  </>;
}
