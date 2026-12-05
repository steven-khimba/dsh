import { useCallback, useState } from "react";
import type { PropertyClient } from "../../adapters/property-client.js";
import { encodeSignedReport, registerObject, registerRecords, registerText, type PropertyRegisterClient } from "../../adapters/property-register-client.js";
import { PartySearchPicker } from "./DealActions.js";
import { formText, Status } from "./internal.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

type Props = { readonly operation: PropertyRegisterClient; readonly propertyClient: PropertyClient };
type Row = ReturnType<typeof registerObject>;
const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });

function cents(input: string): number {
  const parsed = /^(-?)(\d{1,12})(?:\.(\d{1,2}))?$/u.exec(input);
  if (!parsed) throw new RangeError("Enter an amount in euros and cents.");
  const amount = Number(parsed[2]) * 100 + Number((parsed[3] ?? "").padEnd(2, "0"));
  return parsed[1] === "-" ? -amount : amount;
}

export function LedgerSetup(props: Props) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Set up bank accounts and client matters</summary>
    {open ? <Setup {...props} /> : null}
  </details>;
}

function Setup({ operation, propertyClient }: Props) {
  const load = useCallback(async (signal: AbortSignal) => {
    const status = registerObject(await operation("ledger.status", {}, { signal }));
    const revision = status["revision"];
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) throw new Error("The ledger revision is unavailable.");
    return { revision, active: status["active"] === true, accounts: registerRecords(status["accounts"]).map(registerObject) };
  }, [operation]);
  const resource = useRegisterResource(load);
  const mutation = useRegisterMutation(operation);
  const [saved, setSaved] = useState("");
  const data = resource.data;
  return <section>
    {resource.loading ? <Status message="Loading the supporting ledger…" /> : null}
    {resource.failure ? <Status message={resource.failure} error /> : null}
    <Status message={saved} />
    {data?.accounts.length ? <ul>
      {data.accounts.map(account => {
        const opening = account["opening_balance_cents"];
        return <li key={String(account["id"])}>{registerText(account["name"])} · {registerText(account["id"])}
          {" · opening "}{typeof opening === "number" ? euro.format(opening / 100) : "Unavailable"}</li>;
      })}
    </ul> : null}
    {data && !data.active ? <form key={`bank-${String(data.revision)}`} onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      setSaved("");
      mutation.run("ledger.bank_account.add", () => ({
        expectedRevision: data.revision, id: formText(values, "id"), name: formText(values, "name"),
        moneyKind: formText(values, "moneyKind"), verifiedOpeningBalanceCents: cents(formText(values, "opening")),
      }), response => {
        const id = registerText(registerObject(response)["id"]);
        setSaved(id ? `Bank account saved with reference ${id}.` : "Bank account saved.");
        resource.refresh();
      }).catch(() => undefined);
    }}>
      <fieldset disabled={mutation.busy}>
        <legend>Verified bank account</legend>
        <label>Account reference <input name="id" maxLength={100} pattern="[A-Za-z0-9_\-]+" required /></label>
        <label>Account name <input name="name" maxLength={200} required /></label>
        <label>Account type <select name="moneyKind" required>
          <option value="">Select an account type</option><option value="client">Client money</option><option value="office">Office money</option>
        </select></label>
        <label>Verified opening balance (€) <input name="opening" inputMode="decimal" required /></label>
        <label><input type="checkbox" required />I verified the account details and opening balance against the official books.</label>
        <button type="submit" className="secondary">Save bank account</button>
      </fieldset>
    </form> : null}
    {data ? <form key={`matter-${String(data.revision)}`} onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      setSaved("");
      mutation.run("ledger.matter.add", () => {
        const partyId = formText(values, "partyId");
        if (!partyId) throw new Error("Choose the exact People record for the client matter.");
        const reference = formText(values, "reference");
        return { expectedRevision: data.revision, id: reference, reference, partyId,
          expectedReceiptCents: cents(formText(values, "expected")), entitlementSource: formText(values, "source") };
      }, response => {
        const id = registerText(registerObject(response)["id"]);
        setSaved(id ? `Client matter saved with reference ${id}.` : "Client matter saved.");
        resource.refresh();
      }).catch(() => undefined);
    }}>
      <fieldset disabled={mutation.busy}>
        <legend>Client matter</legend>
        <label>Matter reference <input name="reference" maxLength={100} pattern="[A-Za-z0-9_\-]+" required /></label>
        <PartySearchPicker client={propertyClient} label="Client" name="partyId" single />
        <label>Expected receipt (€) <input name="expected" inputMode="decimal" required /></label>
        <label>Reviewed entitlement source <input name="source" maxLength={500} required /></label>
        <button type="submit" className="secondary">Save client matter</button>
      </fieldset>
    </form> : null}
    {data && !data.active && data.accounts.length ? <CutoverEvidence accounts={data.accounts} operation={operation} /> : null}
    <Status message={mutation.failure ?? ""} error={Boolean(mutation.failure)} />
  </section>;
}

function CutoverEvidence({ accounts, operation }: { readonly accounts: readonly Row[]; readonly operation: PropertyRegisterClient }) {
  const [kind, setKind] = useState("bank_account");
  const [reference, setReference] = useState("");
  const upload = useRegisterMutation(operation);
  return <details>
    <summary>File reviewed opening evidence</summary>
    <form onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      setReference("");
      upload.run("document.create", async () => {
        const file = values.get("file");
        if (!(file instanceof File)) throw new Error("Choose the verified opening evidence PDF.");
        const ownerId = formText(values, "ownerId");
        if (!ownerId) throw new Error("Choose the bank account or enter the client matter reference.");
        return { ownerKind: kind, ownerId, classification: "statement", source: "verified_ledger_cutover",
          verificationStatus: "reviewed", accessLevel: "accounting", filename: file.name,
          contentType: "application/pdf", contentBase64: await encodeSignedReport(file) };
      }, result => {
        const document = registerObject(registerObject(result)["document"]);
        const documentId = registerText(document["id"]), digest = registerText(document["digest"]);
        const sourceRef = registerText(document["filename"]), documentVersion = document["revision"];
        if (!documentId || !digest || !sourceRef || typeof documentVersion !== "number" ||
            document["ownerId"] !== formText(values, "ownerId") || document["ownerKind"] !== kind ||
            document["accessLevel"] !== "accounting" || document["verificationStatus"] !== "reviewed") {
          throw new Error("The new accounting evidence reference could not be verified.");
        }
        setReference(JSON.stringify({ source: kind === "bank_account" ? "bank_statement" : "legacy_client_ledger",
          sourceRef, digest, verified: true, documentId, documentVersion }, null, 2));
      }).catch(() => undefined);
    }}>
      <fieldset disabled={upload.busy}>
        <legend>Opening evidence PDF</legend>
        <label>Evidence belongs to <select value={kind} onChange={event => { setKind(event.target.value); setReference(""); }}>
          <option value="bank_account">Bank account</option>
          <option value="client_matter">Client matter</option>
        </select></label>
        {kind === "bank_account" ? <label>Opening evidence bank account <select name="ownerId" required>
          <option value="">Select a bank account</option>
          {accounts.map(account => <option value={String(account["id"])} key={String(account["id"])}>{registerText(account["name"])}</option>)}
        </select></label> : <label>Opening evidence matter reference <input name="ownerId" maxLength={100} required /></label>}
        <label>Opening evidence PDF file <input type="file" name="file" accept=".pdf,application/pdf" required /></label>
        <label><input type="checkbox" required />I verified this PDF against the official books for the selected account or matter.</label>
        <button type="submit" className="secondary">File opening evidence</button>
      </fieldset>
      <Status message={upload.failure ?? ""} error={Boolean(upload.failure)} />
    </form>
    {reference ? <label>Opening manifest evidence reference <textarea value={reference} rows={8} readOnly /></label> : null}
  </details>;
}
