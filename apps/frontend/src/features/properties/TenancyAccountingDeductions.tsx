import { useCallback, useState, type SubmitEvent } from "react";
import { encodeSignedReport, registerObject, registerRecords, registerText,
  type PropertyRegisterClient, type RegisterRecord } from "../../adapters/property-register-client.js";
import { Status, formText } from "./internal.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";
import { dublinDateTimeIso } from "./viewing-workflow.js";

const statementReview = "I verified that this exact statement was furnished to the mandate clients after the recorded service, and that its fixed fee, net amount, VAT and gross amount match the signed mandate.";
const transferReview = "I verified that this exact evidence records an external client-to-office transfer for the furnished fee statement; this CRM action does not move or post money.";
const eur = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });
const amountFor = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) ? eur.format(value / 100) : "unavailable";

function exactPdf(data: FormData): Promise<{ filename: string; contentBase64: string }> {
  const file = data.get("evidence");
  if (!(file instanceof File) || !file.size || file.size > 20 * 1024 * 1024 || !/\.pdf$/iu.test(file.name)) {
    throw new Error("Choose a PDF evidence file up to 20 MB.");
  }
  return file.slice(0, 5).text().then(async prefix => {
    if (prefix !== "%PDF-") throw new Error("Choose a valid PDF evidence file.");
    return { filename: file.name, contentBase64: await encodeSignedReport(file) };
  });
}

interface Props {
  readonly tenancy: RegisterRecord;
  readonly operation: PropertyRegisterClient;
}

export function TenancyAccountingDeductions({ tenancy, operation }: Props) {
  const [open, setOpen] = useState(false);
  const load = useCallback(async (signal: AbortSignal) => {
    if (!open) return null;
    return registerObject(await operation("managed_tenancy.accounting_deductions.list", {
      tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision,
    }, { signal }));
  }, [open, operation, tenancy.id, tenancy.revision]);
  const resource = useRegisterResource(load);
  const statementUpload = useRegisterMutation(operation);
  const transferUpload = useRegisterMutation(operation);
  const posting = useRegisterMutation(operation);
  const [statementId, setStatementId] = useState("");
  const [postingTransferId, setPostingTransferId] = useState("");
  const [prepared, setPrepared] = useState<{ readonly proposalId: string; readonly expiresAt: string; readonly preview: ReturnType<typeof registerObject> }>();
  const [postingMessage, setPostingMessage] = useState("");
  const data = resource.data;
  const authority = data?.["authority"] ? registerObject(data["authority"]) : undefined;
  const clients = Array.isArray(data?.["clientPartyIds"])
    ? data["clientPartyIds"].filter((value): value is string => typeof value === "string" && value.length > 0) : [];
  const statements = data ? registerRecords(data["statements"]).map(registerObject) : [];
  const transfers = data ? registerRecords(data["transfers"]).map(registerObject) : [];
  const fee = (key: string) => typeof authority?.[key] === "number" ? authority[key] : undefined;
  const grossCents = fee("grossCents");
  const vatCents = fee("vatCents");
  const maximumOccurrences = typeof authority?.["maximumOccurrences"] === "number" ? authority["maximumOccurrences"] : undefined;
  const ledgerRevision = typeof data?.["ledgerRevision"] === "number" ? data["ledgerRevision"] : undefined;

  function postingInput(item: ReturnType<typeof registerObject>) {
    const document = registerObject(item["document"]);
    if (ledgerRevision === undefined) throw new Error("Refresh to load the current accounting revision.");
    return {
      expectedRevision: ledgerRevision, tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision,
      transferEvidenceDocumentId: document["id"], expectedTransferEvidenceDocumentVersion: document["revision"],
      expectedTransferEvidenceDocumentDigest: document["digest"],
    };
  }

  function uploadStatement(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    statementUpload.run("managed_tenancy.accounting_deductions.fee_statement.upload", async () => ({
      tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision,
      occurrence: Number(formText(values, "occurrence")),
      servicePeriodStart: formText(values, "servicePeriodStart"), servicePeriodEnd: formText(values, "servicePeriodEnd"),
      furnishedAt: dublinDateTimeIso(formText(values, "furnishedAt")), furnishedToPartyIds: clients,
      fee: {
        currency: registerText(authority?.["currency"]), description: registerText(authority?.["description"]),
        chargeBasis: registerText(authority?.["chargeBasis"]), netCents: fee("netCents"),
        vatRateBasisPoints: fee("vatRateBasisPoints"), vatCents: fee("vatCents"), grossCents: fee("grossCents"),
      },
      reviewDeclaration: statementReview, ...await exactPdf(values),
    }), () => { form.reset(); resource.refresh(); }).catch(() => undefined);
  }

  function uploadTransfer(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const selected = statements.find(item => registerText(registerObject(item["document"])["id"]) === statementId);
    if (!selected) return;
    const document = registerObject(selected["document"]);
    transferUpload.run("managed_tenancy.accounting_deductions.external_transfer.upload", async () => ({
      tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision,
      feeStatementDocumentId: document["id"], expectedFeeStatementDocumentVersion: document["revision"],
      expectedFeeStatementDocumentDigest: document["digest"], matterId: formText(values, "matterId"),
      bankAccountId: formText(values, "bankAccountId"), statementImportId: formText(values, "statementImportId"),
      bankLineId: formText(values, "bankLineId"), reviewDeclaration: transferReview, ...await exactPdf(values),
    }), () => { form.reset(); setStatementId(""); resource.refresh(); }).catch(() => undefined);
  }

  return <details className="property-composer" onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Fixed agency fee evidence</summary>
    <p>Record the furnished fee statement and evidence of an external client-to-office transfer. DSH does not move or post money here.</p>
    {resource.loading && open ? <Status message="Loading fixed-fee authority and evidence…" /> : null}
    {resource.failure ? <Status message={resource.failure} error /> : null}
    {authority ? <>
      <dl>
        <dt>Signed authority</dt><dd>{registerText(authority["description"])}</dd>
        <dt>Gross fixed fee</dt><dd>{grossCents === undefined ? "Unrecorded" : eur.format(grossCents / 100)}</dd>
        <dt>VAT</dt><dd>{vatCents === undefined ? "Unrecorded" : eur.format(vatCents / 100)}</dd>
        <dt>Occurrence limit</dt><dd>{maximumOccurrences === undefined ? "Unrecorded" : String(maximumOccurrences)}</dd>
        <dt>Mandate clients</dt><dd>{clients.join(" · ")}</dd>
      </dl>
      <form onSubmit={uploadStatement}>
        <fieldset disabled={statementUpload.busy}>
          <legend>Furnished fee statement</legend>
          <label>Occurrence<input name="occurrence" type="number" min="1" max={maximumOccurrences} step="1" required /></label>
          <label>Service period starts<input name="servicePeriodStart" type="date" required /></label>
          <label>Service period ends<input name="servicePeriodEnd" type="date" required /></label>
          <label>Furnished to every mandate client at<input name="furnishedAt" type="datetime-local" required /></label>
          <label>Exact furnished statement PDF<input name="evidence" type="file" accept=".pdf,application/pdf" required /></label>
          <label><input type="checkbox" required />{statementReview}</label>
          <button type="submit">Record furnished statement</button>
        </fieldset>
        <Status message={statementUpload.failure ?? ""} error={Boolean(statementUpload.failure)} />
      </form>
      {statements.length ? <form onSubmit={uploadTransfer}>
        <fieldset disabled={transferUpload.busy}>
          <legend>External transfer evidence</legend>
          <label>Furnished statement<select required value={statementId} onChange={event => { setStatementId(event.currentTarget.value); }}>
            <option value="">Choose statement</option>
            {statements.map(item => {
              const document = registerObject(item["document"]); const statement = registerObject(item["statement"]);
              return <option key={String(document["id"])} value={String(document["id"])}>
                Occurrence {String(statement["occurrence"])} · {registerText(document["filename"])}
              </option>;
            })}
          </select></label>
          <label>Landlord client matter ID<input name="matterId" required maxLength={128} /></label>
          <label>Client bank account ID<input name="bankAccountId" required maxLength={128} /></label>
          <label>Approved statement import ID<input name="statementImportId" required maxLength={128} /></label>
          <label>Exact approved debit row ID<input name="bankLineId" required maxLength={128} /></label>
          <label>External transfer evidence PDF<input name="evidence" type="file" accept=".pdf,application/pdf" required /></label>
          <label><input type="checkbox" required />{transferReview}</label>
          <button type="submit">Record transfer evidence</button>
        </fieldset>
        <Status message={transferUpload.failure ?? ""} error={Boolean(transferUpload.failure)} />
      </form> : null}
      {statements.length || transfers.length ? <p>{String(statements.length)} furnished statement(s) · {String(transfers.length)} external transfer record(s).</p> : null}
      {transfers.length ? <section>
        <h3>Post the reviewed client-bank record</h3>
        <p>This records the gross fee against received rent and the exact approved bank debit. It does not initiate a transfer or post office income. The posting administrator must be different from the staff who reviewed the fee evidence.</p>
        <ul>{transfers.map(item => {
          const document = registerObject(item["document"]); const transfer = registerObject(item["transfer"]);
          return <li key={String(document["id"])}>{registerText(document["filename"])} · {registerText(transfer["transferredAt"])} · {eur.format(Number(transfer["grossCents"]) / 100)}
            <button type="button" className="secondary" disabled={posting.busy || ledgerRevision === undefined} onClick={() => {
              posting.run("managed_tenancy.accounting_deductions.client_transfer.post", () => postingInput(item), value => {
                const result = registerObject(value); const proposalId = registerText(result["proposalId"]);
                const expiresAt = registerText(result["expiresAt"]); if (!proposalId || !expiresAt) throw new Error("The CRM did not return a posting proposal.");
                setPostingMessage(""); setPrepared({ proposalId, expiresAt, preview: registerObject(result["preview"]) });
                setPostingTransferId(String(document["id"]));
              }).catch(() => undefined);
            }}>Prepare posting</button>
          </li>;
        })}</ul>
        {prepared ? <div>
          <p>Proposal expires {prepared.expiresAt}.</p>
          <p>Gross {amountFor(prepared.preview["grossCents"])} · net {amountFor(prepared.preview["netCents"])} · VAT {amountFor(prepared.preview["vatCents"])} · no external movement or office-ledger posting.</p>
          <button type="button" disabled={posting.busy} onClick={() => {
            const selected = transfers.find(item => String(registerObject(item["document"])["id"]) === postingTransferId);
            if (!selected) return;
            posting.run("managed_tenancy.accounting_deductions.client_transfer.post", () => ({
              ...postingInput(selected), proposalId: prepared.proposalId,
            }), () => { setPrepared(undefined); setPostingTransferId(""); setPostingMessage("Client-ledger fee posting recorded."); resource.refresh(); }).catch(() => undefined);
          }}>Confirm reviewed client-ledger posting</button>
        </div> : null}
        {postingMessage ? <Status message={postingMessage} /> : null}
        <Status message={posting.failure ?? ""} error={Boolean(posting.failure)} />
      </section> : null}
    </> : data ? <Status message="This tenancy has no current typed fixed-fee authority in its exact signed landlord mandate." /> : null}
  </details>;
}
