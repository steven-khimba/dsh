import { useCallback, useState, type Dispatch, type SetStateAction } from "react";
import { downloadRegisterFile, encodeSignedReport, registerObject, registerRecords, registerText, type PropertyRegisterClient } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { RegisterEvidenceDocumentPages, useRegisterEvidenceDocuments } from "./register-evidence-documents.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

type Row = ReturnType<typeof registerObject>;
type TimingItem = { readonly id: string; readonly description: string; readonly amountCents: number; readonly evidence: readonly Row[] };
const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });

function amount(value: unknown): string {
  return typeof value === "number" && Number.isSafeInteger(value) ? euro.format(value / 100) : "Unavailable";
}

export function BankReconciliation({ operation }: { readonly operation: PropertyRegisterClient }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Reconcile a client bank account</summary>
    {open ? <ReconciliationForm operation={operation} /> : null}
  </details>;
}

function ReconciliationForm({ operation }: { readonly operation: PropertyRegisterClient }) {
  const load = useCallback(async (signal: AbortSignal) => {
    const status = registerObject(await operation("ledger.status", {}, { signal }));
    if (status["active"] !== true) return null;
    const ledgerRevision = status["revision"];
    if (typeof ledgerRevision !== "number" || !Number.isSafeInteger(ledgerRevision)) {
      throw new Error("The CRM returned an invalid ledger revision.");
    }
    const result = registerObject(await operation("ledger.statement.review_queue", { summaryOnly: true, reviewStatus: "approved" }, { signal }));
    const names = new Map(registerRecords(status["accounts"]).map(registerObject)
      .filter(account => account["money_kind"] === "client")
      .map(account => [registerText(account["id"]), registerText(account["name"])]));
    const statements = registerRecords(result["imports"]).map(registerObject).flatMap(statement => {
      const id = registerText(statement["id"]);
      const bankAccountId = registerText(statement["bank_account_id"]);
      const periodStart = registerText(statement["period_start"]);
      const periodEnd = registerText(statement["period_end"]);
      const account = names.get(bankAccountId);
      if (!id || !bankAccountId || !periodStart || !periodEnd || !account
        || statement["kind"] !== "pdf" || statement["complete_statement"] !== 1 || statement["review_status"] !== "approved") return [];
      return [{ id, bankAccountId, periodStart, periodEnd, account, source: registerText(statement["source_ref"]) }];
    });
    return { ledgerRevision, periods: statements };
  }, [operation]);
  const resource = useRegisterResource(load);
  const reconcile = useRegisterMutation(operation);
  const [selected, setSelected] = useState("");
  const [result, setResult] = useState<Row>();
  const [timingItems, setTimingItems] = useState<readonly TimingItem[]>([]);
  const data = resource.data;
  const chosen = data?.periods.find(statement => statement.id === selected);
  return <section>
    {resource.loading ? <Status message="Loading reviewed statements…" /> : null}
    {resource.failure ? <Status message={resource.failure} error /> : null}
    {data === null ? <Status message="Activate the supporting ledger first." /> : null}
    {data && data.periods.length === 0 ? <Status message="No approved, complete client bank statements are available." /> : null}
    {resource.failure || data ? <button className="secondary" type="button" disabled={reconcile.busy} onClick={() => {
      setResult(undefined);
      setSelected("");
      setTimingItems([]);
      resource.refresh();
    }}>Reload statements</button> : null}
    {data?.periods.length ? <>
      <label>Reviewed statement period <select value={selected} required disabled={reconcile.busy || Boolean(result)} onChange={event => {
        setSelected(event.target.value);
        setTimingItems([]);
      }}>
        <option value="">Select a statement period</option>
        {data.periods.map(statement => <option key={statement.id} value={statement.id}>
          {statement.account} · {statement.periodStart} to {statement.periodEnd}{statement.source ? ` · ${statement.source}` : ""}
        </option>)}
      </select></label>
      {chosen && !result ? <ReconciliationTimingItems key={chosen.id} operation={operation}
        bankAccountId={chosen.bankAccountId} items={timingItems} setItems={setTimingItems} busy={reconcile.busy} /> : null}
      <form onSubmit={event => {
        event.preventDefault();
        if (!chosen) return;
        setResult(undefined);
        reconcile.run("ledger.reconciliation.create", () => ({
          expectedRevision: data.ledgerRevision, bankAccountId: chosen.bankAccountId,
          periodStart: chosen.periodStart, periodEnd: chosen.periodEnd, statementImportId: chosen.id,
          ...(timingItems.length ? { timingItems } : {}),
        }), response => { setResult(registerObject(response)); }).catch(() => undefined);
      }}>
      <Status message={reconcile.failure ?? ""} error={Boolean(reconcile.failure)} />
      <button className="secondary" type="submit" disabled={!chosen || reconcile.busy || Boolean(result)}>Calculate reconciliation</button>
      </form>
    </> : null}
    {result ? <ReconciliationResult result={result} operation={operation} /> : null}
  </section>;
}

function ReconciliationTimingItems(props: {
  readonly operation: PropertyRegisterClient; readonly bankAccountId: string; readonly items: readonly TimingItem[];
  readonly setItems: Dispatch<SetStateAction<readonly TimingItem[]>>; readonly busy: boolean;
}) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Record bank timing items{props.items.length ? ` (${String(props.items.length)})` : ""}</summary>
    {open ? <TimingEvidence {...props} /> : null}
  </details>;
}

function TimingEvidence({ operation, bankAccountId, items, setItems, busy }: Parameters<typeof ReconciliationTimingItems>[0]) {
  const documents = useRegisterEvidenceDocuments(operation, "bank_statement", bankAccountId);
  const upload = useRegisterMutation(operation);
  const [failure, setFailure] = useState("");
  const evidence = documents.documents.filter(document => ["reviewed", "verified"].includes(registerText(document["verificationStatus"]) ?? ""));
  return <section>
    <p>Enter a positive amount when the bank statement exceeds the cash book, or a negative amount when it is lower. This makes no journal entry.</p>
    <form onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      upload.run("document.create", async () => {
        const pdf = values.get("pdf");
        if (!(pdf instanceof File)) throw new Error("Choose the exact accounting evidence PDF.");
        return { ownerKind: "bank_account", ownerId: bankAccountId, classification: "statement", source: "reconciliation_timing_evidence",
          verificationStatus: "reviewed", accessLevel: "accounting", filename: pdf.name,
          contentType: "application/pdf", contentBase64: await encodeSignedReport(pdf) };
      }, documents.addUploaded).catch(() => undefined);
    }}>
      <fieldset disabled={busy || upload.busy}>
        <legend>File reviewed timing evidence</legend>
        <label>Timing evidence PDF <input type="file" name="pdf" accept=".pdf,application/pdf" required /></label>
        <label><input type="checkbox" required />I verified the PDF and its relationship to this bank timing item.</label>
        <button type="submit" className="secondary">File timing evidence</button>
      </fieldset>
      <Status message={upload.failure ?? ""} error={Boolean(upload.failure)} />
    </form>
    <RegisterEvidenceDocumentPages documents={documents} />
    {evidence.length ? <form onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const rawAmount = formText(values, "amount");
      const parsed = /^(-?)(\d{1,12})(?:\.(\d{1,2}))?$/u.exec(rawAmount);
      const document = evidence.find(item => item["id"] === formText(values, "evidence"));
      if (!parsed || !document) { setFailure("Choose exact evidence and enter a signed amount in euros and cents."); return; }
      const amountCents = (parsed[1] ? -1 : 1) * (Number(parsed[2]) * 100 + Number((parsed[3] ?? "").padEnd(2, "0")));
      if (!Number.isSafeInteger(amountCents) || amountCents === 0) { setFailure("Enter a non-zero timing amount."); return; }
      const record = { id: crypto.randomUUID(), description: formText(values, "description"), amountCents,
        evidence: [{ source: "bank_timing_item", sourceRef: document["filename"], digest: document["digest"], verified: true,
          documentId: document["id"], documentVersion: document["revision"] }] };
      setItems(current => [...current, record]);
      setFailure("");
      event.currentTarget.reset();
    }}>
      <fieldset disabled={busy}>
        <legend>Add to this reconciliation</legend>
        <label>Timing item description <input name="description" maxLength={1000} required /></label>
        <label>Signed timing amount (€) <input name="amount" inputMode="decimal" required /></label>
        <label>Reviewed timing evidence <select name="evidence" required>
          <option value="">Select a filed PDF</option>
          {evidence.map(document => <option value={String(document["id"])} key={String(document["id"])}>{registerText(document["filename"])}</option>)}
        </select></label>
        <button type="submit" className="secondary">Add timing item</button>
      </fieldset>
    </form> : null}
    <Status message={failure} error={Boolean(failure)} />
    {items.length ? <ul>{items.map(item => <li key={item.id}>{item.description} · {amount(item.amountCents)}{" "}
      <button type="button" className="secondary" disabled={busy} onClick={() => {
        setItems(current => current.filter(value => value.id !== item.id));
      }} aria-label={`Remove timing item ${item.description}`}>Remove</button>
    </li>)}</ul> : null}
  </section>;
}

function ReconciliationResult({ result, operation }: { readonly result: Row; readonly operation: PropertyRegisterClient }) {
  const exportBatch = useRegisterMutation(operation);
  const download = useRegisterMutation(operation);
  const [files, setFiles] = useState<Row>();
  const reconciliationId = registerText(result["reconciliationId"]);
  const revision = result["revision"];
  return <>
    <h3>{result["complete"] === true ? "Reconciliation complete" : "Reconciliation has outstanding items"}</h3>
    <dl>
      <dt>Statement closing balance</dt><dd>{amount(result["statementClosingBalanceCents"])}</dd>
      <dt>Cash book closing balance</dt><dd>{amount(result["cashBookBalanceCents"])}</dd>
      <dt>Client-ledger control balance</dt><dd>{amount(result["clientControlBalanceCents"])}</dd>
      {result["timingItemsCents"] ? <><dt>Explained timing items</dt><dd>{amount(result["timingItemsCents"])}</dd></> : null}
      <dt>Unexplained difference</dt><dd>{amount(result["unexplainedDifferenceCents"])}</dd>
    </dl>
    {Array.isArray(result["blockers"]) && result["blockers"].length ? <ul>
      {result["blockers"].map(message => <li key={String(message)}>{registerText(message)}</li>)}
    </ul> : null}
    {result["complete"] === true && reconciliationId && typeof revision === "number" && !files ?
      <button type="button" className="secondary" disabled={exportBatch.busy} onClick={() => {
        exportBatch.run("ledger.reconciliation.export", () => ({ reconciliationId, expectedRevision: revision }),
          response => { setFiles(registerObject(response)); }).catch(() => undefined);
      }}>Prepare supporting reports</button> : null}
    {files ? ["pdf", "csv"].map(kind => {
      const documentId = registerText(files[`${kind}DocumentId`]);
      return documentId ? <button key={kind} type="button" className="secondary" disabled={download.busy} onClick={() => {
        download.run("document.content", () => ({ documentId }), response => {
          const value = registerObject(response);
          const document = registerObject(value["document"]);
          const filename = registerText(document["filename"]), content = registerText(value["contentBase64"]);
          if (document["id"] !== documentId || !filename || !content) throw new Error("The supporting report could not be verified.");
          downloadRegisterFile(filename, content);
        }).catch(() => undefined);
      }}>Download {kind.toUpperCase()}</button> : null;
    }) : null}
    <Status message={exportBatch.failure ?? download.failure ?? ""} error={Boolean(exportBatch.failure || download.failure)} />
  </>;
}
