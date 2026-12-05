import { useCallback, useState } from "react";
import {
  downloadSignedReport, encodeSignedReport, registerObject, registerRecord, registerRecords, registerText,
  type PropertyRegisterClient, type RegisterRecord,
} from "../../adapters/property-register-client.js";
import { errorMessage, formText, Status } from "./internal.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

type Props = { readonly repair: RegisterRecord; readonly tenancyRevision: number; readonly operation: PropertyRegisterClient };
type Row = ReturnType<typeof registerObject>;
type Purpose = "contractor_quote" | "landlord_authorisation" | "contractor_invoice";
const prefix = "managed_tenancy.repair_review.";
const declaration = "I verified written approval from the recorded landlords for this exact quote, work scope and spending limit.";
const invoiceDeclaration = "I verified this final invoice against the approved repair quote, contractor and spending limit.";
const purposeBySource = {
  repair_contractor_quote: "contractor_quote", repair_landlord_authorisation: "landlord_authorisation",
  repair_contractor_invoice: "contractor_invoice",
} as const;
const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });
const displayAmount = (value: unknown) => typeof value === "number" ? euro.format(value / 100) : "—";

function price(value: string) {
  if (!/^\d{1,12}(?:\.\d{1,2})?$/u.test(value)) throw new Error("Enter an amount in euro and cents.");
  const [whole = "", fragment = ""] = value.split(".");
  return Number(whole) * 100 + Number(fragment.padEnd(2, "0"));
}

function evidenceReference(document: Row) {
  return { documentId: document["id"], documentRevision: document["revision"], documentDigest: document["digest"] };
}

export function RepairQuoteReview(props: Props) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Quotes and spending authorisation</summary>
    {open ? <Review {...props} /> : null}
  </details>;
}

function Review({ repair, tenancyRevision, operation }: Props) {
  const scope = { caseId: repair.id, expectedCaseRevision: repair.revision, expectedTenancyRevision: tenancyRevision };
  const read = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation(prefix + "list", {
      caseId: repair.id, expectedCaseRevision: repair.revision, expectedTenancyRevision: tenancyRevision,
    }, { signal }));
    return {
      eligible: result["eligible"] === true, invoiceEligible: result["invoiceEligible"] === true, reason: registerText(result["reason"]),
      landlords: registerRecords(result["landlords"]).map(registerObject),
      documents: registerRecords(result["evidence"]).map(registerObject),
      entries: registerRecords(result["entries"]).map(registerRecord),
    };
  }, [operation, repair.id, repair.revision, tenancyRevision]);
  const resource = useRegisterResource(read);
  const upload = useRegisterMutation(operation);
  const save = useRegisterMutation(operation);
  const download = useRegisterMutation(operation);
  const [purpose, setPurpose] = useState<Purpose>("contractor_quote");
  const [query, setQuery] = useState("");
  const [contacts, setContacts] = useState<Row[]>([]);
  const [selected, setSelected] = useState<Row>();
  const [contactError, setContactError] = useState<string>();
  const [searching, setSearching] = useState(false);
  const data = resource.data;
  const quotes = data?.entries.filter(record => record.data["type"] === "quote") ?? [];
  const approvals = data?.entries.filter(record => record.data["type"] === "authorisation") ?? [];
  const invoices = data?.entries.filter(record => record.data["type"] === "invoice") ?? [];
  const openQuotes = quotes.filter(quote => !approvals.some(record => registerObject(record.data["approval"])["quoteId"] === quote.id));
  const unbilled = approvals.filter(approval =>
    !invoices.some(record => registerObject(record.data["invoice"])["authorisationId"] === approval.id));
  const uploadPurpose = data?.eligible ? purpose : "contractor_invoice";
  const documentFor = (id: string) => {
    const document = data?.documents.find(row => row["id"] === id);
    if (!document) throw new Error("Select the reviewed evidence PDF.");
    return evidenceReference(document);
  };
  return <>
    {resource.loading ? <Status message="Loading repair evidence…" /> : null}
    {resource.failure ? <>
      <Status message={resource.failure} error />
      <button type="button" className="secondary" onClick={resource.refresh}>Retry repair evidence</button>
    </> : null}
    {data?.reason ? <Status message={data.reason} /> : null}
    {data?.documents.length ? <ul>
      {data.documents.map(document => <li key={registerText(document["id"])}>
        <button type="button" className="secondary" disabled={download.busy} onClick={() => {
          download.run(prefix + "evidence.content", () => ({
            caseId: repair.id, purpose: purposeBySource[registerText(document["source"]) as keyof typeof purposeBySource],
            evidence: evidenceReference(document),
          }), value => {
            const result = registerObject(value);
            const bytes = registerText(result["contentBase64"]);
            if (!bytes) throw new Error("The repair PDF is unavailable.");
            downloadSignedReport(registerText(document["filename"]) ?? "repair-evidence.pdf", bytes);
          }).catch(() => undefined);
        }}>{registerText(document["filename"])}</button>
      </li>)}
    </ul> : null}
    {download.failure ? <Status message={download.failure} error /> : null}
    {quotes.length ? <ul>{quotes.map(record => {
      const quote = registerObject(record.data["quote"]);
      const approvalRecord = approvals.find(candidate => registerObject(candidate.data["approval"])["quoteId"] === record.id);
      const approval = approvalRecord ? registerObject(approvalRecord.data["approval"]) : null;
      return <li key={record.id}>
        <strong>{registerText(quote["workSummary"])} · {displayAmount(quote["amountCents"])}</strong>
        <p>{approval ? <>Written authorisation recorded for up to {displayAmount(approval["maxSpendCents"])}
          {" "}through {registerText(approval["validThrough"])}.</> : "Awaiting landlord authorisation."}</p>
      </li>;
    })}</ul> : null}
    {invoices.length ? <ul>{invoices.map(record => {
      const invoice = registerObject(record.data["invoice"]);
      return <li key={record.id}>Invoice {registerText(invoice["invoiceReference"])} · {displayAmount(invoice["grossCents"])} recorded</li>;
    })}</ul> : null}
    {data?.invoiceEligible ? <>
      <form onSubmit={event => {
        event.preventDefault();
        const element = event.currentTarget;
        const file = new FormData(element).get("evidence");
        upload.run(prefix + "evidence.upload", async () => {
          if (!(file instanceof File) || file.size > 2_000_000) throw new Error("Choose a reviewed PDF up to 2 MB.");
          return { ...scope, purpose: uploadPurpose, filename: file.name, contentBase64: await encodeSignedReport(file) };
        }, () => { element.reset(); resource.refresh(); }).catch(() => undefined);
      }}>
        <fieldset className="property-register-fields" disabled={upload.busy}>
          <legend>File reviewed repair evidence</legend>
          <label>Evidence purpose <select value={uploadPurpose} onChange={event => {
            setPurpose(event.target.value as Purpose);
          }}>
            {data.eligible ? <>
              <option value="contractor_quote">Contractor quote</option>
              <option value="landlord_authorisation">Written landlord authorisation</option>
            </> : null}
            <option value="contractor_invoice">Contractor invoice</option>
          </select></label>
          <label>Reviewed PDF <input type="file" name="evidence" accept=".pdf,application/pdf" required /></label>
          <label><input type="checkbox" required />I checked that this document belongs to this repair and evidence purpose.</label>
          <Status message={upload.failure ?? ""} error={Boolean(upload.failure)} />
          <button type="submit" className="secondary">File repair evidence</button>
        </fieldset>
      </form>
      {data.eligible ? <form onSubmit={event => {
        event.preventDefault();
        const element = event.currentTarget;
        const fields = new FormData(element);
        save.run(prefix + "quote.record", () => {
          if (!selected) throw new Error("Select the contractor’s CRM contact.");
          const contractor = registerRecord(selected);
          return { ...scope, quote: {
            contractor: { id: contractor.id, revision: contractor.revision, kind: selected["kind"] },
            amountCents: price(formText(fields, "amount")), receivedOn: formText(fields, "received"),
            validThrough: formText(fields, "expires") || null, workSummary: formText(fields, "summary"),
            evidence: documentFor(formText(fields, "document")),
          } };
        }, () => {
          element.reset();
          setQuery("");
          setSelected(undefined);
          setContacts([]);
          resource.refresh();
        }).catch(() => undefined);
      }}>
        <fieldset className="property-register-fields" disabled={save.busy}>
          <legend>Record contractor quote</legend>
          <label>Find contractor contact <input value={query} maxLength={200} disabled={searching} onChange={event => {
            setQuery(event.target.value);
            setSelected(undefined);
            setContacts([]);
          }} /></label>
          <button type="button" className="secondary" disabled={searching || !query.trim()} onClick={() => {
            setSearching(true);
            setContactError(undefined);
            operation("party.search", { query: query.trim(), limit: 10 }).then(result => {
              setContacts(registerRecords(result).map(registerObject)
                .filter(row => row["kind"] === "person" || row["kind"] === "organisation"));
            }).catch((error: unknown) => { setContactError(errorMessage(error)); }).finally(() => { setSearching(false); });
          }}>Search CRM contacts</button>
          {contactError ? <Status message={contactError} error /> : null}
          {contacts.length ? <label>Contractor contact <select value={registerText(selected?.["id"]) ?? ""} onChange={event => {
            setSelected(contacts.find(row => row["id"] === event.target.value));
          }} required>
            <option value="">Select a CRM contact</option>
            {contacts.map(row => {
              const record = registerRecord(row);
              return <option key={record.id} value={record.id}>
                {registerText(record.data["displayName"]) ?? registerText(record.data["legalName"])}
              </option>;
            })}
          </select></label> : null}
          <label>Quote total including VAT (€) <input name="amount" inputMode="decimal" required /></label>
          <label>Quote received on <input name="received" type="date" required /></label>
          <label>Quote valid through <input name="expires" type="date" /></label>
          <label>Quoted work <textarea name="summary" maxLength={1000} required /></label>
          <EvidenceSelect documents={data.documents} source="repair_contractor_quote" label="Reviewed quote PDF" />
          <button type="submit" className="secondary">Save contractor quote</button>
        </fieldset>
      </form> : null}
      {data.eligible && openQuotes.length ? <form onSubmit={event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        save.run(prefix + "authorisation.record", () => {
          const quote = openQuotes.find(item => item.id === formText(fields, "quote"));
          if (!quote) throw new Error("Select the approved quote.");
          return { ...scope, approval: {
            quoteId: quote.id, quoteRevision: quote.revision, maxSpendCents: price(formText(fields, "amount")),
            confirmedOn: formText(fields, "confirmed"), validThrough: formText(fields, "expires"),
            landlords: data.landlords.map(landlord => registerObject(landlord["reference"])),
            evidence: documentFor(formText(fields, "document")), declaration,
          } };
        }, resource.refresh).catch(() => undefined);
      }}>
        <fieldset className="property-register-fields" disabled={save.busy}>
          <legend>Record written spending authorisation</legend>
          <p>Recorded landlords {data.landlords.map(landlord => registerText(landlord["label"])).join(", ")}</p>
          <label>Approved quote <select name="quote" defaultValue="" required>
            <option value="">Select a reviewed quote</option>
            {openQuotes.map(record => {
              const quote = registerObject(record.data["quote"]);
              return <option key={record.id} value={record.id}>
                {registerText(quote["workSummary"])} · {displayAmount(quote["amountCents"])}
              </option>;
            })}
          </select></label>
          <label>Approved spending limit including VAT (€) <input name="amount" inputMode="decimal" required /></label>
          <label>Written approval confirmed on <input name="confirmed" type="date" required /></label>
          <label>Authorisation valid through <input name="expires" type="date" required /></label>
          <EvidenceSelect documents={data.documents} source="repair_landlord_authorisation" label="Reviewed landlord approval PDF" />
          <label><input type="checkbox" required />{declaration}</label>
          <button type="submit" className="secondary">Save spending authorisation</button>
        </fieldset>
      </form> : null}
      {unbilled.length ? <form onSubmit={event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        save.run(prefix + "invoice.record", () => {
          const authorisation = unbilled.find(item => item.id === formText(fields, "authorisation"));
          if (!authorisation) throw new Error("Select the recorded authorisation.");
          return { ...scope, invoice: {
            authorisationId: authorisation.id, authorisationRevision: authorisation.revision,
            invoiceReference: formText(fields, "reference"), issuedOn: formText(fields, "issuedOn"),
            receivedOn: formText(fields, "receivedOn"), dueOn: formText(fields, "dueOn") || null,
            grossCents: price(formText(fields, "gross")), vatCents: price(formText(fields, "vat")),
            evidence: documentFor(formText(fields, "document")), declaration: invoiceDeclaration,
          } };
        }, resource.refresh).catch(() => undefined);
      }}>
        <fieldset className="property-register-fields" disabled={save.busy}>
          <legend>Record final contractor invoice</legend>
          <label>Spending authorisation <select name="authorisation" defaultValue="" required>
            <option value="">Select an authorisation</option>
            {unbilled.map(record => {
              const approval = registerObject(record.data["approval"]);
              const quote = quotes.find(item => item.id === approval["quoteId"]);
              return <option key={record.id} value={record.id}>
                {quote ? registerText(registerObject(quote.data["quote"])["workSummary"]) : null} · {displayAmount(approval["maxSpendCents"])}
              </option>;
            })}
          </select></label>
          <label>Invoice reference <input name="reference" maxLength={100} required /></label>
          <label>Invoice issued on <input name="issuedOn" type="date" required /></label>
          <label>Invoice received on <input name="receivedOn" type="date" required /></label>
          <label>Invoice due on <input name="dueOn" type="date" /></label>
          <label>Invoice total including VAT (€) <input name="gross" inputMode="decimal" required /></label>
          <label>VAT included in total (€) <input name="vat" inputMode="decimal" defaultValue="0.00" required /></label>
          <EvidenceSelect documents={data.documents} source="repair_contractor_invoice" label="Reviewed invoice PDF" />
          <label><input type="checkbox" required />{invoiceDeclaration}</label>
          <button type="submit" className="secondary">Save contractor invoice</button>
        </fieldset>
      </form> : null}
      {save.failure ? <Status message={save.failure} error /> : null}
    </> : null}
  </>;
}

function EvidenceSelect({ documents, source, label }: {
  readonly documents: readonly Row[];
  readonly source: string;
  readonly label: string;
}) {
  return <label>{label} <select name="document" required defaultValue="">
    <option value="">Select reviewed evidence</option>
    {documents.filter(document => document["source"] === source).map(document =>
      <option key={registerText(document["id"])} value={registerText(document["id"]) ?? ""}>
        {registerText(document["filename"])}
      </option>)}
  </select></label>;
}
