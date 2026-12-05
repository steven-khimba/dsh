import { useCallback, useState } from "react";
import { downloadRegisterFile, encodeSignedReport, registerObject, registerRecords, registerText, type PropertyRegisterClient } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { RegisterEvidenceDocumentPages, useRegisterEvidenceDocuments } from "./register-evidence-documents.js";
import { BankReturnMatch } from "./TenancyBankReturns.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

type Row = ReturnType<typeof registerObject>;
type StatementManifest = Row & { readonly rows: readonly Row[] };
const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });
const acceptedManifestFields = new Set(["periodStart", "periodEnd", "openingBalanceCents", "closingBalanceCents", "completeStatement", "rows"]);
const correctionRowFields = new Set(["rowId", "sourceOrdinal", "transactionDate", "description", "debitCents", "creditCents", "runningBalanceCents", "sourceTransactionId"]);

function optional(key: string, value: unknown): Row {
  return value === null || value === undefined ? {} : { [key]: value };
}

function correctionManifest(statement: Row, rows: readonly Row[]): StatementManifest {
  return { completeStatement: statement["complete_statement"] === 1,
    ...optional("periodStart", statement["period_start"]), ...optional("periodEnd", statement["period_end"]),
    ...optional("openingBalanceCents", statement["opening_balance_cents"]), ...optional("closingBalanceCents", statement["closing_balance_cents"]),
    rows: rows.map(row => ({ rowId: row["id"], sourceOrdinal: row["source_ordinal"], transactionDate: row["transaction_date"],
      description: row["description"], ...(row["debit_cents"] ? { debitCents: row["debit_cents"] } : {}),
      ...(row["credit_cents"] ? { creditCents: row["credit_cents"] } : {}), ...optional("runningBalanceCents", row["running_balance_cents"]),
      ...optional("sourceTransactionId", Object.hasOwn(row, "source_transaction_id") ? row["source_transaction_id"] :
        row["original"] ? registerObject(row["original"])["sourceTransactionId"] : undefined),
    })),
  };
}

async function readCorrection(file: File, importId: string, rows: readonly Row[]): Promise<StatementManifest> {
  if (!file.size || file.size > 5 * 1024 * 1024) throw new Error("Choose a correction manifest up to 5 MB.");
  const { importId: source, ...manifest } = registerObject(JSON.parse(await file.text()) as unknown);
  if (source !== importId || Object.keys(manifest).some(key => !acceptedManifestFields.has(key)) ||
      typeof manifest["completeStatement"] !== "boolean") {
    throw new Error("Use the correction manifest downloaded for this statement.");
  }
  const corrected = registerRecords(manifest["rows"]).map(registerObject);
  const ids = corrected.flatMap(row => row["rowId"] === undefined ? [] : [row["rowId"]]);
  const existing = new Set(rows.map(row => row["id"]));
  if (ids.length !== existing.size || new Set(ids).size !== ids.length || ids.some(id => !existing.has(id)) ||
      corrected.some(row => Object.keys(row).some(key => !correctionRowFields.has(key)) ||
        typeof row["sourceOrdinal"] !== "number" || !Number.isSafeInteger(row["sourceOrdinal"]) || row["sourceOrdinal"] < 0)) {
    throw new Error("Keep every existing row ID once and give each row its order on the bank statement.");
  }
  return { ...manifest, rows: corrected.sort((a, b) => Number(a["sourceOrdinal"]) - Number(b["sourceOrdinal"])) };
}

function downloadCorrection(importId: string, manifest: ReturnType<typeof correctionManifest>) {
  const url = URL.createObjectURL(new Blob([JSON.stringify({ importId, ...manifest }, null, 2)], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "statement-correction.json";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => { URL.revokeObjectURL(url); }, 1000);
}

function amount(value: unknown): string {
  return typeof value === "number" && Number.isSafeInteger(value) ? euro.format(value / 100) : "";
}

export function BankStatementIntake({ operation }: { readonly operation: PropertyRegisterClient }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Import and review a bank statement</summary>
    {open ? <Intake operation={operation} /> : null}
  </details>;
}

function Intake({ operation }: { readonly operation: PropertyRegisterClient }) {
  const [bankId, setBankId] = useState("");
  const [importId, setImportId] = useState("");
  const [notice, setNotice] = useState("");
  const load = useCallback(async (signal: AbortSignal) => {
    const status = registerObject(await operation("ledger.status", {}, { signal }));
    if (status["active"] !== true) return null;
    const revision = status["revision"];
    if (typeof revision !== "number" || !Number.isSafeInteger(revision)) throw new Error("The ledger revision is unavailable.");
    const queue = registerObject(await operation("ledger.statement.review_queue", { summaryOnly: true, includeReviewed: true }, { signal }));
    const accounts = registerRecords(status["accounts"]).map(registerObject);
    const imports = registerRecords(queue["imports"]).map(registerObject);
    return { revision, accounts, pending: imports.filter(item => item["review_status"] === "pending"),
      rejected: imports.filter(item => item["review_status"] === "rejected") };
  }, [operation]);
  const resource = useRegisterResource(load);
  const data = resource.data;
  const afterChange = () => { resource.refresh(); };
  return <section>
    <Status message={notice} />
    {resource.loading ? <Status message="Loading bank statements…" /> : null}
    {resource.failure ? <Status message={resource.failure} error /> : null}
    {data === null ? <Status message="Activate the supporting ledger first." /> : null}
    {data ? <>
      <label>Statement bank account <select value={bankId} onChange={event => { setBankId(event.target.value); }}>
        <option value="">Select a bank account</option>
        {data.accounts.map(account => <option key={String(account["id"])} value={String(account["id"])}>{registerText(account["name"])}</option>)}
      </select></label>
      {bankId ? <StatementUpload key={bankId} bankId={bankId} revision={data.revision} operation={operation} onImported={id => {
        setImportId(id);
        afterChange();
      }} /> : null}
      {data.pending.length ? <label>Pending statement review <select value={importId} onChange={event => { setImportId(event.target.value); }}>
        <option value="">Select imported statement</option>
        {data.pending.map(item => <option key={String(item["id"])} value={String(item["id"])}>{registerText(item["source_ref"])}</option>)}
      </select></label> : null}
      {data.rejected.length ? <label>Rejected statement <select value={importId} onChange={event => { setImportId(event.target.value); }}>
        <option value="">Select a rejected statement</option>
        {data.rejected.map(item => <option key={String(item["id"])} value={String(item["id"])}>{registerText(item["source_ref"])}</option>)}
      </select></label> : null}
      {data.pending.concat(data.rejected).some(item => item["id"] === importId) ? <StatementReview key={`${importId}:${String(data.revision)}`}
        operation={operation} importId={importId} revision={data.revision} refresh={afterChange} /> : null}
      {data.accounts.some(account => account["money_kind"] === "client") ? <>
        <Safeguarding operation={operation} revision={data.revision} refresh={() => {
          setNotice("The receipt is now held as unallocated client money.");
          afterChange();
        }} />
        <Safeguarding held operation={operation} revision={data.revision} refresh={() => {
          setNotice("The bank return of unallocated client money was recorded.");
          afterChange();
        }} />
      </> : null}
    </> : null}
  </section>;
}

function Safeguarding({ operation, revision, refresh, held = false }: {
  readonly operation: PropertyRegisterClient;
  readonly revision: number; readonly refresh: () => void; readonly held?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>{held ? "Record return of an unallocated client receipt" : "Hold a client receipt pending allocation"}</summary>
    {open ? <SafeguardSources operation={operation} revision={revision} refresh={refresh} held={held} /> : null}
  </details>;
}

function SafeguardSources({ operation, revision, refresh, held }: {
  readonly operation: PropertyRegisterClient; readonly revision: number; readonly refresh: () => void; readonly held: boolean;
}) {
  const [before, setBefore] = useState<Row>();
  const [importId, setImportId] = useState("");
  const load = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("ledger.client_receipt.sources", { ...(before ? { before } : {}), purpose: held ? "return" : "hold" }, { signal }));
    return { statements: registerRecords(result["statements"]).map(registerObject),
      next: result["next"] ? registerObject(result["next"]) : undefined };
  }, [before, held, operation]);
  const resource = useRegisterResource(load);
  return <>
    <p>{held ? "Match a held credit to a later approved debit for the actual return."
      : "Use this when the money has arrived and the agency still needs to confirm who is entitled to it."}</p>
    {resource.failure ? <Status message={resource.failure} error /> : null}
    {resource.data?.statements.length === 0 ? <Status message={held ? "No statements with unapplied held credits on this page."
      : "No approved statements with unresolved client credits on this page."} /> : null}
    {resource.data?.statements.length ? <label>{held ? "Statement with the original held credit" : "Approved client statement"} <select value={importId} onChange={event => { setImportId(event.target.value); }}>
      <option value="">Select a statement</option>
      {resource.data.statements.map(item => {
        const id = registerText(item["id"]);
        return id ? <option value={id} key={id}>{registerText(item["sourceRef"])}</option> : null;
      })}
    </select></label> : null}
    {before ? <button className="secondary" type="button" onClick={() => { setBefore(undefined); setImportId(""); }}>Most recent client statements</button> : null}
    {resource.data?.next ? <button className="secondary" type="button" onClick={() => { setBefore(resource.data?.next); setImportId(""); }}>Older client statements</button> : null}
    {importId ? <SafeguardReceipt key={`${importId}:${String(revision)}`} operation={operation} importId={importId} revision={revision} refresh={refresh} held={held} /> : null}
  </>;
}

function SafeguardReceipt({ operation, importId, revision, refresh, held }: {
  readonly operation: PropertyRegisterClient; readonly importId: string; readonly revision: number; readonly refresh: () => void;
  readonly held: boolean;
}) {
  const load = useCallback(async (signal: AbortSignal) => {
    const queue = registerObject(await operation("ledger.statement.review_queue", { importId }, { signal }));
    const statement = registerRecords(queue["imports"]).map(registerObject).find(item => item["id"] === importId);
    if (!statement || statement["review_status"] !== "approved") throw new Error("Open an approved client statement.");
    return registerRecords(statement["rows"]).map(registerObject).filter(row => row["review_status"] === "approved"
      && (held ? row["held_for_allocation"] === 1 : !row["posted_journal_id"] && !row["unallocated_reason"])
      && typeof row["credit_cents"] === "number" && row["credit_cents"] > 0);
  }, [held, importId, operation]);
  const resource = useRegisterResource(load);
  const mutation = useRegisterMutation(operation);
  const [proposal, setProposal] = useState<{ readonly proposalId: string; readonly input: Row; readonly preview: Row }>();
  const candidates = resource.data ?? [];
  const [selected, setSelected] = useState("");
  if (held) return <section>
    {resource.failure ? <Status message={resource.failure} error /> : null}
    {candidates.length ? <label>Original unallocated client receipt <select value={selected} onChange={event => { setSelected(event.target.value); }}>
      <option value="">Select a held credit</option>
      {candidates.map(row => {
        const journalId = registerText(row["posted_journal_id"]);
        return journalId ? <option value={journalId} key={journalId}>{registerText(row["transaction_date"])} · {amount(row["credit_cents"])}
          {" · "}{registerText(row["description"])}</option> : null;
      })}
    </select></label> : null}
    {selected ? <BankReturnMatch key={selected} operation={operation} journalId={selected} kind="client_receipt" onSaved={refresh} /> : null}
  </section>;
  return <section>
    {resource.failure ? <Status message={resource.failure} error /> : null}
    {resource.data?.length === 0 ? <Status message="No unmatched client credits remain in this statement." /> : null}
    {!proposal && candidates.length ? <form onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const row = candidates.find(item => item["id"] === formText(values, "row"));
      if (!row) return;
      const input = { expectedRevision: revision, importId, rowId: row["id"], reason: formText(values, "reason") };
      mutation.run("ledger.client_receipt.safeguard", () => input, value => {
        const result = registerObject(value);
        const proposalId = registerText(result["proposalId"]), preview = registerObject(result["preview"]);
        if (!proposalId || preview["transactionDate"] !== row["transaction_date"] || preview["amountCents"] !== row["credit_cents"]) {
          throw new Error("The preview does not match the reviewed client credit.");
        }
        setProposal({ proposalId, input, preview });
      }).catch(() => undefined);
    }}>
      <label>Client credit to hold <select name="row" required>
        <option value="">Select an unmatched credit</option>
        {candidates.map(row => {
          const id = registerText(row["id"]);
          return id ? <option value={id} key={id}>{registerText(row["transaction_date"])} · {amount(row["credit_cents"])}
            {" · "}{registerText(row["description"])}</option> : null;
        })}
      </select></label>
      <label>Why allocation is pending <input name="reason" maxLength={1000} required /></label>
      <button className="secondary" type="submit" disabled={mutation.busy}>Review client receipt hold</button>
    </form> : null}
    {proposal ? <>
      <p>{amount(proposal.preview["amountCents"])} · {registerText(proposal.preview["transactionDate"])} · Unallocated client money</p>
      <button type="button" disabled={mutation.busy} onClick={() => {
        mutation.run("ledger.client_receipt.safeguard", () => ({ ...proposal.input, proposalId: proposal.proposalId }), result => {
          if (!registerText(registerObject(result)["journalId"])) throw new Error("The CRM did not confirm the unallocated receipt.");
          refresh();
        }).catch(() => undefined);
      }}>Record unallocated client money</button>
      <button type="button" className="secondary" disabled={mutation.busy} onClick={() => { setProposal(undefined); }}>Cancel client receipt hold</button>
    </> : null}
    <Status message={mutation.failure ?? ""} error={Boolean(mutation.failure)} />
  </section>;
}

function StatementUpload({ operation, bankId, revision, onImported }: {
  readonly operation: PropertyRegisterClient;
  readonly bankId: string;
  readonly revision: number;
  readonly onImported: (id: string) => void;
}) {
  const documents = useRegisterEvidenceDocuments(operation, "bank_statement", bankId);
  const upload = useRegisterMutation(operation);
  const importRows = useRegisterMutation(operation);
  return <>
    <form onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      upload.run("document.create", async () => {
        const file = values.get("file");
        if (!(file instanceof File)) throw new Error("Choose a copy of the bank statement.");
        return { ownerKind: "bank_account", ownerId: bankId, classification: "statement", source: "manual_bank_statement",
          verificationStatus: "unverified", accessLevel: "accounting",
          filename: file.name, contentType: "application/pdf", contentBase64: await encodeSignedReport(file) };
      }, documents.addUploaded).catch(() => undefined);
    }}>
      <label>Bank statement PDF <input type="file" name="file" accept=".pdf,application/pdf" required /></label>
      <Status message={upload.failure ?? ""} error={Boolean(upload.failure)} />
      <button type="submit" className="secondary" disabled={upload.busy}>File bank statement</button>
    </form>
    <RegisterEvidenceDocumentPages documents={documents} />
    {documents.documents.length ? <form onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      importRows.run("ledger.statement.import", async () => {
        const pdf = documents.documents.find(item => item["id"] === formText(values, "pdf"));
        const file = values.get("manifest");
        if (!pdf || !(file instanceof File) || file.size === 0 || file.size > 5 * 1024 * 1024) {
          throw new Error("Choose a bank statement and a row manifest up to 5 MB.");
        }
        const manifest = registerObject(JSON.parse(await file.text()) as unknown);
        if (Object.keys(manifest).some(key => !acceptedManifestFields.has(key))) {
          throw new Error("Use a bank row manifest containing rows, period, balances and completeness.");
        }
        return { ...manifest, expectedRevision: revision, bankAccountId: bankId, documentId: pdf["id"],
          kind: "pdf", sourceRef: registerText(pdf["filename"]), digest: pdf["digest"] };
      }, value => {
        const id = registerText(registerObject(value)["importId"]);
        if (!id) throw new Error("The statement import reference is unavailable.");
        onImported(id);
      }).catch(() => undefined);
    }}>
      <label>Source statement <select name="pdf" required>
        <option value="">Select a filed bank statement</option>
        {documents.documents.map(document => <option key={String(document["id"])} value={String(document["id"])}>
          {registerText(document["filename"])}
        </option>)}
      </select></label>
      <label>Statement rows JSON <input type="file" name="manifest" accept=".json,application/json" required /></label>
      <Status message={importRows.failure ?? ""} error={Boolean(importRows.failure)} />
      <button type="submit" className="secondary" disabled={importRows.busy}>Import rows for review</button>
    </form> : null}
  </>;
}

function StatementReview({ operation, importId, revision, refresh }: {
  readonly operation: PropertyRegisterClient;
  readonly importId: string;
  readonly revision: number;
  readonly refresh: () => void;
}) {
  const [page, setPage] = useState(0);
  const [proposal, setProposal] = useState<{ name: string; input: Row; id: string }>();
  const [correction, setCorrection] = useState<Awaited<ReturnType<typeof readCorrection>>>();
  const [correctionFailure, setCorrectionFailure] = useState("");
  const [reading, setReading] = useState(false);
  const load = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("ledger.statement.review_queue", { importId }, { signal }));
    const statement = registerRecords(result["imports"]).map(registerObject).find(item => item["id"] === importId);
    if (!statement || !["pending", "rejected"].includes(registerText(statement["review_status"]) ?? "")) throw new Error("This statement is no longer awaiting review.");
    return { statement, rows: registerRecords(statement["rows"]).map(registerObject) };
  }, [operation, importId]);
  const resource = useRegisterResource(load);
  const mutation = useRegisterMutation(operation);
  const download = useRegisterMutation(operation);
  const data = resource.data;
  const attested = Boolean(data?.statement["attested_at"]);
  const rejected = data?.statement["review_status"] === "rejected";
  const original = data ? correctionManifest(data.statement, data.rows) : undefined;
  const rowManifest = correction ?? original;
  const displayRows = rowManifest?.rows ?? [];
  const propose = (input: Row, name: string) => {
    mutation.run(name, () => input, value => {
      const id = registerText(registerObject(value)["proposalId"]);
      if (!id) throw new Error("The statement review proposal is unavailable.");
      setProposal({ name, input, id });
    }).catch(() => undefined);
  };
  return <section>
    {resource.failure ? <Status message={resource.failure} error /> : null}
    {data && original && rowManifest ? <>
      <h3>Review {registerText(data.statement["source_ref"])}</h3>
      <p>{registerText(rowManifest["periodStart"])} to {registerText(rowManifest["periodEnd"])} · {rowManifest["completeStatement"] === true ? "Complete" : "Partial"} statement</p>
      <p>{amount(rowManifest["openingBalanceCents"])} opening · {amount(rowManifest["closingBalanceCents"])} closing</p>
      <button type="button" className="secondary" disabled={download.busy} onClick={() => {
        const documentId = registerText(data.statement["document_id"]);
        download.run("document.content", () => {
          if (!documentId) throw new Error("The statement PDF reference is unavailable.");
          return { documentId };
        }, response => {
          const value = registerObject(response);
          const document = registerObject(value["document"]);
          const filename = registerText(document["filename"]), content = registerText(value["contentBase64"]);
          if (!filename || !content || document["id"] !== documentId || document["digest"] !== data.statement["digest"]) {
            throw new Error("The stored PDF does not match the reviewed statement source.");
          }
          downloadRegisterFile(filename, content);
        }).catch(() => undefined);
      }}>Download source bank PDF</button>
      <Status message={download.failure ?? ""} error={Boolean(download.failure)} />
      {!rejected && !proposal && !attested ? <>
        <p>To correct an extraction, download its rows, edit the JSON against the bank PDF and load it for review.</p>
        <button type="button" className="secondary" onClick={() => { downloadCorrection(importId, original); }}>Download correction manifest</button>
        <label>Corrected rows JSON <input type="file" accept=".json,application/json" disabled={reading || mutation.busy} onChange={event => {
          const file = event.currentTarget.files?.[0];
          setCorrection(undefined);
          setCorrectionFailure("");
          setPage(0);
          if (!file) return;
          setReading(true);
          readCorrection(file, importId, data.rows).then(setCorrection).catch((error: unknown) => {
            setCorrectionFailure(error instanceof Error ? error.message : "The correction manifest could not be read.");
          }).finally(() => { setReading(false); });
        }} /></label>
        {correction ? <Status message="Review the corrected rows and totals against the source PDF before attesting." /> : null}
        {correctionFailure ? <Status message={correctionFailure} error /> : null}
      </> : null}
      <table>
        <thead><tr><th scope="col">Date</th><th scope="col">Description</th><th scope="col">Debit</th><th scope="col">Credit</th><th scope="col">Balance</th></tr></thead>
        <tbody>{displayRows.slice(page * 25, (page + 1) * 25).map((row, index) => <tr key={registerText(row["rowId"]) ?? `new-${String(page * 25 + index)}`}>
          <td>{registerText(row["transactionDate"])}</td><td>{registerText(row["description"])}</td>
          <td>{row["debitCents"] ? amount(row["debitCents"]) : ""}</td><td>{row["creditCents"] ? amount(row["creditCents"]) : ""}</td>
          <td>{amount(row["runningBalanceCents"])}</td>
        </tr>)}</tbody>
      </table>
      {displayRows.length > 25 ? <p>
        <button type="button" className="secondary" disabled={page === 0} onClick={() => { setPage(page - 1); }}>Previous rows</button>
        {" "}{page + 1} of {Math.ceil(displayRows.length / 25)}{" "}
        <button type="button" className="secondary" disabled={(page + 1) * 25 >= displayRows.length} onClick={() => { setPage(page + 1); }}>Next rows</button>
      </p> : null}
      {!proposal && rejected ? <form onSubmit={event => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        propose({ expectedRevision: revision, importId, digest: data.statement["digest"], reason: formText(values, "reason") }, "ledger.statement.reopen_rejected");
      }}>
        <label>Reason for reopening <input name="reason" maxLength={1000} required /></label>
        <button type="submit" className="secondary" disabled={mutation.busy}>Reopen for correction</button>
      </form> : !proposal ? <form onSubmit={event => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        if (attested) { propose({ expectedRevision: revision, importId, decision: formText(values, "decision") }, "ledger.statement.review"); return; }
        if (formText(values, "decision") === "rejected") { propose({ expectedRevision: revision, importId, decision: "rejected" }, "ledger.statement.review"); return; }
        propose({ ...rowManifest, expectedRevision: revision, importId, reason: formText(values, "reason") }, "ledger.statement.correct");
      }}>
        <label>Review decision <select name="decision" required>
          <option value="">Select an outcome</option>
          <option value="approved" disabled={reading || Boolean(correctionFailure)}>{attested ? "Approve all attested rows" : "The rows match the source PDF"}</option>
          <option value="rejected">Reject the statement</option>
        </select></label>
        {!attested ? <label>Review note <input name="reason" maxLength={1000} required /></label> : null}
        <label><input type="checkbox" required />I reviewed the statement and all rows against the bank PDF.</label>
        <button type="submit" className="secondary" disabled={mutation.busy || reading}>Review decision</button>
      </form> : <>
        <button type="button" disabled={mutation.busy} onClick={() => {
          mutation.run(proposal.name, () => ({ ...proposal.input, proposalId: proposal.id }), refresh).catch(() => undefined);
        }}>{proposal.name === "ledger.statement.correct" ? "Confirm statement attestation" :
          proposal.name === "ledger.statement.reopen_rejected" ? "Confirm reopening" : "Confirm statement review"}</button>
        <button className="secondary" type="button" disabled={mutation.busy} onClick={() => { setProposal(undefined); }}>Cancel review</button>
      </>}
    </> : null}
    <Status message={mutation.failure ?? ""} error={Boolean(mutation.failure)} />
  </section>;
}
