import { useCallback, useState } from "react";
import {
  encodeSignedReport, registerObject, registerRecord, registerRecords, registerText, type PropertyRegisterClient, type RegisterRecord,
} from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { humanise } from "./model.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

type Props = { readonly tenancy: RegisterRecord; readonly operation: PropertyRegisterClient };
type Row = ReturnType<typeof registerObject>;
const prefix = "managed_tenancy.commercial_diary.";
const declaration = "I verified the date the tenant or their representative received the Revenue stamp certificate for this lease.";
const eur = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });

export function CommercialLeaseDiary(props: Props) {
  const [open, setOpen] = useState(false);
  return <details className="property-register-section" onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Commercial lease diary</summary>
    {open ? <Diary {...props} /> : null}
  </details>;
}

function Diary({ tenancy, operation }: Props) {
  const [after, setAfter] = useState<string>();
  const [purpose, setPurpose] = useState("break_notice");
  const rentPeriodFields = purpose === "rent_step" || purpose === "rent_free";
  const read = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation(prefix + "list", {
      tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision, ...(after ? { after } : {}), limit: 24,
    }, { signal }));
    return {
      records: registerRecords(result["records"]).map(registerObject),
      initialRegister: result["initialRegister"] ? registerObject(result["initialRegister"]) : null,
      clauses: registerObject(result["clauses"]), lettingId: registerText(result["lettingId"]), next: registerText(result["next"]),
      signedOn: registerText(result["leaseSignedOn"]), termDescription: registerText(result["termDescription"]),
    };
  }, [after, operation, tenancy.id, tenancy.revision]);
  const diary = useRegisterResource(read);
  const mutation = useRegisterMutation(operation);
  const data = diary.data;
  return <>
    {diary.loading ? <Status message="Loading commercial lease diary…" /> : null}
    {diary.failure ? <>
      <Status message={diary.failure} error />
      <button type="button" className="secondary" onClick={diary.refresh}>Retry diary</button>
    </> : null}
    {data ? <>
      <details>
        <summary>Recorded lease terms</summary>
        <dl><div><dt>Signed</dt><dd>{data.signedOn}</dd></div>
          {data.termDescription ? <div><dt>Term</dt><dd>{data.termDescription}</dd></div> : null}
          {([
          ["breakClauses", "Break clauses"], ["rentReviewTerms", "Rent review"], ["incentives", "Incentives"],
          ["insuranceResponsibility", "Insurance"], ["ratesResponsibility", "Rates"], ["repairsResponsibility", "Repairs"],
          ["serviceChargeResponsibility", "Service charges"],
        ] as const).map(([field, label]) => {
          const value = data.clauses[field];
          const term = Array.isArray(value) ? value.map(registerText).filter(Boolean).join(" · ") : registerText(value);
          return <div key={field}><dt>{label}</dt><dd>{term || "Refer to the signed lease"}</dd></div>;
        })}</dl>
      </details>
      <h3>Contractual dates and clauses</h3>
      {data.records.length ? <ul>
        {data.records.map(row => {
          const entry = registerRecord(row);
          const clause = registerObject(entry.data["clause"]);
          const resolved = entry.data["resolved"] ? registerObject(entry.data["resolved"]) : null;
          const window = clause["noticeWindow"] ? registerObject(clause["noticeWindow"]) : null;
          const rent = clause["rentPeriod"] ? registerObject(clause["rentPeriod"]) : null;
          return <li key={entry.id}><details>
            <summary>{humanise(registerText(clause["purpose"]) ?? "")} · {humanise(registerText(row["diaryStatus"]) ?? "")}</summary>
            <p>{registerText(clause["clauseReference"])} · {registerText(clause["detail"])}</p>
            {clause["actionOn"] ? <p>Reviewed action date {registerText(clause["actionOn"])}</p> : null}
            {window ? <p>Notice window {registerText(window["opensOn"])} to {registerText(window["closesOn"])}</p> : null}
            {clause["effectiveOn"] ? <p>Effective on {registerText(clause["effectiveOn"])}</p> : null}
            {rent ? <p>{typeof rent["rentCents"] === "number" ? eur.format(rent["rentCents"] / 100) : ""}
              {" per "}{registerText(rent["frequency"])} · {registerText(rent["from"])} to before {registerText(rent["endExclusive"])}</p> : null}
            {resolved ? <p>{registerText(resolved["recordedOn"])} · {registerText(resolved["note"])}</p> : <form onSubmit={event => {
              event.preventDefault();
              const fields = new FormData(event.currentTarget);
              mutation.run(prefix + "clause.resolve", () => ({
                id: entry.id, expectedRevision: entry.revision, note: formText(fields, "note"),
              }), diary.refresh).catch(() => undefined);
            }}>
              <label>Review outcome <textarea name="note" maxLength={1000} required /></label>
              <button type="submit" className="secondary" disabled={mutation.busy}>Record review outcome</button>
            </form>}
          </details></li>;
        })}
      </ul> : <Status message="No contractual diary entries." />}
      {after ? <button type="button" className="secondary" onClick={() => { setAfter(undefined); }}>First entries</button> : null}
      {data.next ? <button type="button" className="secondary" onClick={() => { setAfter(data.next ?? undefined); }}>More entries</button> : null}
      <form onSubmit={event => {
        event.preventDefault();
        const element = event.currentTarget;
        const fields = new FormData(element);
        const actionOn = formText(fields, "actionOn") || null;
        const opensOn = formText(fields, "opensOn"), closesOn = formText(fields, "closesOn");
        const effectiveOn = formText(fields, "effectiveOn");
        const from = formText(fields, "rentFrom"), endExclusive = formText(fields, "rentEnd");
        mutation.run(prefix + "clause.record", () => {
          const frequency = formText(fields, "frequency"), rent = formText(fields, "rent");
          if ((from || endExclusive) && (!from || !endExclusive || !frequency || !rent)) {
            throw new Error("Enter both rent dates, the agreed amount and the rent frequency.");
          }
          return {
            tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision,
            clause: { purpose: formText(fields, "purpose"), clauseReference: formText(fields, "reference"),
              detail: formText(fields, "detail"), actionOn, reviewState: actionOn ? "reviewed_date" : "needs_review",
              ...(opensOn || closesOn ? { noticeWindow: { opensOn, closesOn } } : {}),
              ...(effectiveOn ? { effectiveOn } : {}),
              ...(from && endExclusive ? { rentPeriod: { from, endExclusive, frequency,
                rentCents: Math.round(Number(rent) * 100) } } : {}) },
          };
        }, () => {
          element.reset();
          setPurpose("break_notice");
          setAfter(undefined);
          diary.refresh();
        }).catch(() => undefined);
      }}>
        <fieldset className="property-register-fields" disabled={mutation.busy}>
          <legend>Record lease clause</legend>
          <label>Diary item <select name="purpose" value={purpose} onChange={event => { setPurpose(event.currentTarget.value); }}>
            <option value="break_notice">Break notice</option><option value="rent_review">Rent review</option>
            <option value="rent_step">Stepped rent</option><option value="rent_free">Rent-free period</option>
            <option value="insurance">Insurance</option><option value="rates">Rates</option><option value="repairs">Repairs</option>
            <option value="vat_review">VAT review</option><option value="assignment">Assignment</option>
            <option value="variation">Variation</option><option value="renewal">Renewal</option>
          </select></label>
          <label>Signed clause or document reference <input name="reference" maxLength={250} required /></label>
          <label>Clause or review issue <textarea name="detail" maxLength={2000} required /></label>
          <label>Reviewed action date <input name="actionOn" type="date" /></label>
          {purpose === "break_notice" || purpose === "renewal" ? <>
            <label>Notice window opens <input name="opensOn" type="date" /></label>
            <label>Notice window closes <input name="closesOn" type="date" /></label>
          </> : null}
          {purpose === "assignment" || purpose === "variation" ? <label>Effective date <input name="effectiveOn" type="date" /></label> : null}
          {rentPeriodFields ? <>
            <label>Rent period starts <input name="rentFrom" type="date" /></label>
            <label>Next period starts <input name="rentEnd" type="date" /></label>
            <label>Rent per period (€) <input key={purpose} name="rent" type="number" step="0.01" min="0"
              defaultValue={purpose === "rent_free" ? "0" : undefined} readOnly={purpose === "rent_free"} /></label>
            <label>Rent frequency <select name="frequency" defaultValue="">
              <option value="" disabled>Choose the agreed frequency</option>
              <option value="week">Week</option><option value="month">Month</option>
              <option value="quarter">Quarter</option><option value="year">Year</option>
            </select></label>
          </> : null}
          <p>Leave the date blank for clauses that need interpretation or supporting evidence.</p>
          <button type="submit" className="secondary">Save diary entry</button>
        </fieldset>
      </form>
      <Status message={mutation.failure ?? ""} error={Boolean(mutation.failure)} />
      {data.lettingId ? <RegisterEvidence operation={operation} tenancy={tenancy} lettingId={data.lettingId}
        source={data.initialRegister} refresh={diary.refresh} /> : null}
    </> : null}
  </>;
}

function RegisterEvidence({ operation, tenancy, lettingId, source, refresh }: Props & {
  readonly lettingId: string; readonly source: Row | null; readonly refresh: () => void;
}) {
  const record = source ? registerRecord(source) : null;
  const stamp = record ? registerObject(record.data["receipt"]) : null;
  const filing = record?.data["filingProof"] ? registerObject(record.data["filingProof"]) : null;
  const purpose = stamp ? "commercial_psra_filing" : "commercial_stamp_receipt";
  const readDocuments = useCallback(async (signal: AbortSignal) => {
    const files = registerObject(await operation("document.search", {
      ownerKind: "letting_transaction", ownerId: lettingId, classification: "correspondence", limit: 100,
    }, { signal }));
    return registerRecords(files["documents"]).map(registerObject).filter(file =>
      file["source"] === purpose && file["accessLevel"] === "restricted"
      && ["reviewed", "verified"].includes(registerText(file["verificationStatus"]) ?? ""));
  }, [lettingId, operation, purpose]);
  const files = useRegisterResource(readDocuments);
  const upload = useRegisterMutation(operation);
  const save = useRegisterMutation(operation);
  return <section>
    <h3>Commercial Leases Register</h3>
    <p>Track the initial return from the evidenced date of receipt of the Revenue stamp certificate.
      The tenant or their written representative files the return. <a href="https://www.psr.ie/psra-registers/commercial-leases-register/">PSRA guidance</a></p>
    {record && stamp ? <dl>
      <dt>Certificate received</dt><dd>{registerText(stamp["receivedOn"])}</dd>
      <dt>Initial return diary deadline</dt><dd>{registerText(record.data["deadlineOn"])}</dd>
      <dt>Evidence status</dt><dd>{humanise(registerText(source?.["diaryStatus"]) ?? "")}</dd>
      {filing ? <>
        <dt>Filed with PSRA</dt><dd>{registerText(filing["filedOn"])}</dd>
        <dt>Acknowledgement received</dt><dd>{registerText(filing["receivedOn"])}</dd>
      </> : null}
    </dl> : <p>Record the certificate receipt to calculate the deadline.</p>}
    {filing ? null : <>
      <form key={purpose} onSubmit={event => {
        event.preventDefault();
        const element = event.currentTarget;
        const file = new FormData(element).get("evidence");
        upload.run("document.create", async () => {
          if (!(file instanceof File)) throw new Error("Choose a reviewed PDF document.");
          return { ownerKind: "letting_transaction", ownerId: lettingId, classification: "correspondence",
            source: purpose, verificationStatus: "reviewed", accessLevel: "restricted", filename: file.name,
            contentType: "application/pdf", contentBase64: await encodeSignedReport(file) };
        }, () => { element.reset(); files.refresh(); }).catch(() => undefined);
      }}>
        <fieldset className="property-register-fields" disabled={upload.busy}>
          <legend>File {stamp ? "PSRA filing acknowledgement" : "Revenue certificate receipt"}</legend>
          <label>Reviewed evidence PDF <input type="file" name="evidence" accept=".pdf,application/pdf" required /></label>
          <label><input type="checkbox" required />I checked this evidence against the same commercial lease.</label>
          <button type="submit" className="secondary">File restricted evidence</button>
        </fieldset>
      </form>
      <Status message={upload.failure ?? files.failure ?? ""} error={Boolean(upload.failure ?? files.failure)} />
      {files.data?.length ? <form onSubmit={event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        save.run(prefix + (stamp ? "register.filing" : "register.receipt"), () => {
          const document = files.data?.find(item => item["id"] === formText(fields, "documentId"));
          if (!document) throw new Error("Choose the matching reviewed evidence.");
          const evidence = { documentId: document["id"], documentVersion: document["revision"],
            documentDigest: document["digest"], receivedOn: formText(fields, "receivedOn") };
          return stamp && record
            ? { id: record.id, expectedRevision: record.revision, proof: { ...evidence, filedOn: formText(fields, "filedOn") } }
            : { tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision, receipt: evidence,
              receivedBy: formText(fields, "receivedBy"), declaration };
        }, refresh).catch(() => undefined);
      }}>
        <fieldset className="property-register-fields" disabled={save.busy}>
          <legend>Record {stamp ? "filing acknowledgement" : "certificate receipt"}</legend>
          {stamp ? <label>Filing date <input type="date" name="filedOn" required /></label>
            : <label>Received by <select name="receivedBy">
              <option value="tenant">Tenant</option><option value="tenant_representative">On behalf of the tenant</option>
            </select></label>}
          <label>{stamp ? "Acknowledgement receipt date" : "Certificate receipt date"} <input type="date" name="receivedOn" required /></label>
          <label>Reviewed evidence <select name="documentId" required defaultValue="">
            <option value="">Select a document</option>
            {files.data.map(file => <option key={registerText(file["id"])} value={registerText(file["id"]) ?? ""}>
              {registerText(file["filename"])}</option>)}
          </select></label>
          <label><input type="checkbox" required />{stamp ? "I verified the filing date and acknowledgement." : declaration}</label>
          <button type="submit" className="secondary">{stamp ? "Record filed return evidence" : "Record receipt and calculate deadline"}</button>
        </fieldset>
      </form> : null}
      <Status message={save.failure ?? ""} error={Boolean(save.failure)} />
    </>}
  </section>;
}
