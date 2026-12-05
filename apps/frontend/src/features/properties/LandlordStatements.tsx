import { useCallback, useState } from "react";
import { downloadRegisterFile, registerObject, registerRecords, registerText, type PropertyRegisterClient, type RegisterRecord } from "../../adapters/property-register-client.js";
import { Status } from "./internal.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";
import { LandlordStatementAccess } from "./LandlordStatementAccess.js";

type Row = ReturnType<typeof registerObject>;

const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });

function amount(value: unknown): string {
  return typeof value === "number" && Number.isSafeInteger(value) ? euro.format(value / 100) : "Unavailable";
}

function totalsFrom(statement: Row): Row {
  return registerObject(statement["totals"]);
}

interface LandlordStatementsProps {
  readonly operation: PropertyRegisterClient;
  readonly tenancy: RegisterRecord;
}

export function LandlordStatements(props: LandlordStatementsProps) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Release a landlord statement</summary>
    {open ? <LandlordStatementWorkspace {...props} /> : null}
  </details>;
}

function LandlordStatementWorkspace({ operation, tenancy }: LandlordStatementsProps) {
  const load = useCallback(async (signal: AbortSignal) => registerObject(await operation("landlord_statement.context", {
    tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision,
  }, { signal })), [operation, tenancy.id, tenancy.revision]);
  const context = useRegisterResource(load);
  const preview = useRegisterMutation(operation);
  const release = useRegisterMutation(operation);
  const read = useRegisterMutation(operation);
  const exportFiles = useRegisterMutation(operation);
  const downloadFiles = useRegisterMutation(operation);
  const [exportResult, setExported] = useState<Row>();
  const [matterId, setMatterId] = useState("");
  const [reconciliationId, setReconciliationId] = useState("");
  const [declarationsAccepted, setDeclarationsAccepted] = useState(false);
  const [withholdingDeclaration, setWithholdingDeclaration] = useState("not_applicable");
  const [feeDeclaration, setFeeDeclaration] = useState("none");
  const [vatDeclaration, setVatDeclaration] = useState("not_applicable");
  const [review, setPreviewed] = useState<{ readonly selection: string; readonly statement: Row; readonly digest: string }>();
  const [opened, setOpened] = useState<{ readonly document: Row; readonly statement: Row }>();
  const openedId = registerText(opened?.document["id"]);
  const exported = exportResult && openedId && exportResult["statementDocumentId"] === openedId
    && exportResult["statementDocumentVersion"] === opened?.document["revision"]
    && exportResult["statementDocumentDigest"] === opened?.document["digest"] ? exportResult : undefined;
  const [correctionOfDocumentId, setCorrectionOfDocumentId] = useState<string>();
  const [rollForwardFromDocumentId, setRollForwardFromDocumentId] = useState<string>();
  const data = context.data;
  const matters = data ? registerRecords(data["matters"]).map(registerObject) : [];
  const reconciliations = data ? registerRecords(data["reconciliations"]).map(registerObject) : [];
  const released = data ? registerRecords(data["released"]).map(registerObject) : [];
  const selectedReconciliation = reconciliations.find(item => item["id"] === reconciliationId);
  const correctionStatement = correctionOfDocumentId ? opened?.statement : undefined;
  const periodStart = correctionStatement ? registerText(correctionStatement["periodStart"])
    : registerText(selectedReconciliation?.["periodStart"]);
  const periodEnd = correctionStatement ? registerText(correctionStatement["periodEnd"])
    : registerText(selectedReconciliation?.["periodEnd"]);
  const depositCents = data?.["depositCents"];
  const declarations = {
    ownership: "sole_landlord", feesAndOutlays: feeDeclaration, vat: vatDeclaration, withholding: withholdingDeclaration,
    deposits: typeof depositCents === "number" && depositCents > 0 ? "protected_deposit_only" : "no_deposit_activity",
  };
  const input = periodStart && periodEnd && matterId && reconciliationId ? {
    tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision, matterId, reconciliationId, periodStart, periodEnd,
    declarations, ...(correctionOfDocumentId ? { correctionOfDocumentId } : {}),
    ...(rollForwardFromDocumentId ? { rollForwardFromDocumentId } : {}),
  } : undefined;
  const selection = JSON.stringify(input);
  const previewed = review?.selection === selection && declarationsAccepted ? review : undefined;
  const resetSelection = () => { setPreviewed(undefined); };
  const downloadExport = (kind: "pdf" | "csv") => {
    if (!exported) return;
    const exportedDocument = registerObject(exported[`${kind}Document`]);
    const documentId = registerText(exportedDocument["id"]);
    const expectedContentType = kind === "pdf" ? "application/pdf" : "text/csv";
    if (!documentId) return;
    downloadFiles.run("document.content", () => ({ documentId }), response => {
      const value = registerObject(response);
      const document = registerObject(value["document"]);
      const filename = registerText(document["filename"]);
      const contentType = registerText(document["contentType"]);
      const contentBase64 = registerText(value["contentBase64"]);
      if (document["id"] !== documentId || contentType !== expectedContentType || !filename || !contentBase64) {
        throw new Error("The frozen statement export could not be verified.");
      }
      downloadRegisterFile(filename, contentBase64, contentType);
    }).catch(() => undefined);
  };
  const showStatement = (statement: Row) => {
    const totals = totalsFrom(statement);
    return <>
      <dl>
        <dt>Statement period</dt><dd>{registerText(statement["periodStart"])} to {registerText(statement["periodEnd"])}</dd>
        <dt>Opening landlord balance</dt><dd>{amount(statement["openingBalanceCents"])}</dd>
        <dt>Rent received and allocated</dt><dd>{amount(totals["netRentAllocatedCents"])}</dd>
        <dt>Protected tenancy deposit</dt><dd>{amount(totals["protectedDepositBalanceCents"])}</dd>
        <dt>Rent paid externally to landlord</dt><dd>{amount(totals["netRentDistributedCents"])}</dd>
        <dt>Agency fees excluding VAT</dt><dd>{amount(totals["feesCents"] ?? 0)}</dd>
        <dt>VAT on agency fees</dt><dd>{amount(totals["vatCents"] ?? 0)}</dd>
        <dt>Gross agency fee</dt><dd>{amount(typeof totals["feesCents"] === "number" && typeof totals["vatCents"] === "number"
          ? totals["feesCents"] + totals["vatCents"] : 0)}</dd>
        <dt>NLWT withheld</dt><dd>{amount(totals["withholdingCents"] ?? 0)}</dd>
        <dt>NLWT remitted to Revenue</dt><dd>{amount(totals["nlwtRemittedCents"] ?? 0)}</dd>
        <dt>NLWT still held for Revenue</dt><dd>{amount(totals["nlwtOutstandingCents"] ?? 0)}</dd>
        <dt>Rent still distributable</dt><dd>{amount(totals["distributableRentCents"])}</dd>
        <dt>Client-level closing balance</dt><dd>{amount(totals["closingBalanceCents"])}</dd>
      </dl>
      <p>The protected deposit is shown separately and is never included in distributable rent.</p>
    </>;
  };

  return <section>
    <p>This creates a frozen staff accounting record. It does not publish to a landlord portal or transfer money.</p>
    {context.loading ? <Status message="Loading reconciled statement sources…" /> : null}
    {context.failure ? <div><Status message={context.failure} error />
      <button type="button" className="secondary" onClick={context.refresh}>Retry statement sources</button></div> : null}
    {data && matters.length === 0 ? <Status message="No open client matter belongs to the sole recorded landlord." /> : null}
    {data && reconciliations.length === 0 ? <Status message="Complete a client-bank reconciliation without differences or timing items first." /> : null}
    {data && matters.length > 0 && reconciliations.length > 0 ? <>
      {correctionStatement ? <div>
        <p>Correction of {registerText(opened?.document["filename"]) ?? correctionOfDocumentId}.</p>
        <button type="button" className="secondary" onClick={() => {
          setCorrectionOfDocumentId(undefined); setPreviewed(undefined);
        }}>Cancel correction</button>
      </div> : null}
      {rollForwardFromDocumentId ? <p>New contiguous period carried forward from the selected frozen statement.</p> : null}
      <label>Landlord client matter <select required value={matterId} onChange={event => {
        setMatterId(event.target.value); resetSelection();
      }}>
        <option value="">Select a client matter</option>
        {matters.map(item => <option key={String(item["id"])} value={String(item["id"])}>{registerText(item["reference"])}</option>)}
      </select></label>
      <label>{correctionStatement ? "Later completed reconciliation" : "Completed reconciliation"}<select required value={reconciliationId}
        onChange={event => { setReconciliationId(event.target.value); resetSelection(); }}>
        <option value="">Select a reconciliation</option>
        {reconciliations.map(item => <option key={String(item["id"])} value={String(item["id"])}>
          {registerText(item["periodStart"])} to {registerText(item["periodEnd"])} · {registerText(item["capturedAt"])}
        </option>)}
      </select></label>
      <label>Withholding declaration <select value={withholdingDeclaration} onChange={event => {
        setWithholdingDeclaration(event.target.value); setDeclarationsAccepted(false); resetSelection();
      }}>
        <option value="not_applicable">No withholding applies</option>
        <option value="nlwt_collection_agent_20_percent">NLWT collection agent — exact 20% shown</option>
      </select></label>
      <label>Agency fee declaration <select value={feeDeclaration} onChange={event => {
        setFeeDeclaration(event.target.value); setDeclarationsAccepted(false); resetSelection();
      }}>
        <option value="none">No agency fee transfer in this statement</option>
        <option value="reviewed_fixed_fee_transfer">Reviewed fixed-fee transfer shown</option>
      </select></label>
      <label>Fee VAT declaration <select value={vatDeclaration} onChange={event => {
        setVatDeclaration(event.target.value); setDeclarationsAccepted(false); resetSelection();
      }}>
        <option value="not_applicable">No fee VAT in this statement</option>
        <option value="reviewed_fixed_fee_vat">Reviewed fixed-fee VAT shown</option>
      </select></label>
      <label><input type="checkbox" checked={declarationsAccepted} onChange={event => {
        setDeclarationsAccepted(event.target.checked); resetSelection();
      }} />I verified sole landlord ownership; the selected fixed-fee, VAT and withholding declarations match the frozen ledger; no unrecorded outlay is deducted; and any tenancy deposit shown is protected client money.</label>
      <button type="button" className="secondary" disabled={!input || !declarationsAccepted || preview.busy}
        onClick={() => { if (input) preview.run("landlord_statement.preview", () => input,
          value => {
            const result = registerObject(value);
            const digest = registerText(result["reviewDigest"]);
            if (!digest) throw new Error("The statement preview is missing its review reference.");
            setPreviewed({ selection, statement: registerObject(result["statement"]), digest });
          }).catch(() => undefined); }}>
        {correctionStatement ? "Preview linked correction" : rollForwardFromDocumentId ? "Preview next-period statement" : "Preview landlord statement"}
      </button>
      <Status message={preview.failure ?? ""} error={Boolean(preview.failure)} />
      {previewed ? <section>
        <h3>{correctionStatement ? "Correction preview" : "Statement preview"}</h3>
        {showStatement(previewed.statement)}
        <button type="button" disabled={!input || release.busy || preview.busy} onClick={() => {
          if (!input) return;
          const operationName = correctionStatement ? "landlord_statement.correction.release" : "landlord_statement.release";
          release.run(operationName, () => ({ ...input, expectedReviewDigest: previewed.digest }), value => {
            const result = registerObject(value);
            const document = registerObject(result["document"]);
            const statement = registerObject(result["statement"]);
            setExported(undefined);
            setOpened({ document, statement });
            setCorrectionOfDocumentId(undefined);
            setRollForwardFromDocumentId(undefined);
            setPreviewed(undefined);
            context.refresh();
          }).catch(() => undefined);
        }}>{correctionStatement ? "Release linked correction" : rollForwardFromDocumentId ? "Release next-period statement" : "Release frozen statement"}</button>
      </section> : null}
      <Status message={release.failure ?? ""} error={Boolean(release.failure)} />
    </> : null}
    {opened ? <section>
      <h3>Released statement version</h3>
      {showStatement(opened.statement)}
      {data?.["portalAccessEnabled"] === true ? <LandlordStatementAccess key={`${String(opened.document["id"])}:${String(opened.document["digest"])}`}
        operation={operation} tenancy={tenancy} document={opened.document} statement={opened.statement} /> : null}
      {!correctionOfDocumentId ? <button type="button" className="secondary" onClick={() => {
        const documentId = registerText(opened.document["id"]);
        const originalMatterId = registerText(opened.statement["matterId"]);
        if (!documentId || !originalMatterId) return;
        setMatterId(originalMatterId);
        setReconciliationId("");
        setDeclarationsAccepted(false);
        setPreviewed(undefined);
        setRollForwardFromDocumentId(undefined);
        setCorrectionOfDocumentId(documentId);
      }}>Prepare a correction from this version</button> : null}
      {!correctionOfDocumentId && !rollForwardFromDocumentId ? <button type="button" className="secondary" onClick={() => {
        const documentId = registerText(opened.document["id"]);
        const originalMatterId = registerText(opened.statement["matterId"]);
        if (!documentId || !originalMatterId) return;
        setMatterId(originalMatterId); setReconciliationId(""); setDeclarationsAccepted(false); setPreviewed(undefined);
        setRollForwardFromDocumentId(documentId);
      }}>Prepare the next period</button> : null}
      <button type="button" className="secondary" disabled={exportFiles.busy} onClick={() => {
        const documentId = registerText(opened.document["id"]);
        setExported(undefined);
        if (documentId) exportFiles.run("landlord_statement.export", () => ({ documentId }), value => {
          const result = registerObject(value);
          if (result["statementDocumentId"] !== documentId || result["statementDocumentVersion"] !== opened.document["revision"]
            || result["statementDocumentDigest"] !== opened.document["digest"]) {
            throw new Error("The exports belong to a different landlord statement version.");
          }
          setExported(result);
        }).catch(() => undefined);
      }}>Reproduce PDF and CSV</button>
      <Status message={exportFiles.failure ?? ""} error={Boolean(exportFiles.failure)} />
      {exported ? <div>
        <Status message="The exact frozen PDF and CSV are ready." />
        <button type="button" className="secondary" disabled={downloadFiles.busy} onClick={() => { downloadExport("pdf"); }}>Download frozen PDF</button>
        <button type="button" className="secondary" disabled={downloadFiles.busy} onClick={() => { downloadExport("csv"); }}>Download frozen CSV</button>
      </div> : null}
      <Status message={downloadFiles.failure ?? ""} error={Boolean(downloadFiles.failure)} />
    </section> : null}
    {released.length ? <section>
      <h3>Released versions</h3>
      <ul>{released.map(document => <li key={String(document["id"])}>
        <button type="button" className="secondary" disabled={read.busy} onClick={() => {
          const documentId = registerText(document["id"]);
          if (!documentId) return;
          read.run("landlord_statement.get", () => ({ documentId }), value => {
            const result = registerObject(value);
            setExported(undefined);
            setOpened({ document: registerObject(result["document"]), statement: registerObject(result["statement"]) });
            setCorrectionOfDocumentId(undefined);
            setRollForwardFromDocumentId(undefined);
            setPreviewed(undefined);
          }).catch(() => undefined);
        }}>Open {registerText(document["filename"]) ?? "released statement"}</button>
      </li>)}</ul>
      <Status message={read.failure ?? ""} error={Boolean(read.failure)} />
    </section> : null}
  </section>;
}
