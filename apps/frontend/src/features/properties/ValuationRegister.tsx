import { useCallback, useState, type SubmitEvent } from "react";
import {
  downloadSignedReport, encodeSignedReport, parseRegisterCursor, type PropertyRegisterClient, type RegisterCursor, type RegisterRecord,
  registerObject, registerRecord, registerRecords, registerText,
} from "../../adapters/property-register-client.js";
import type { StaffMember } from "../../adapters/people-client.js";
import type { PropertyClient } from "../../adapters/property-client.js";
import type { FeatureProps } from "../../contracts/application.js";
import { registerRecordHash } from "../../contracts/property-register-route.js";
import { ConfirmDialog } from "../../shared/Dialog.js";
import { PageHeader } from "../../shared/PageHeader.js";
import { PartySearchPicker } from "./DealActions.js";
import { errorMessage, formText, Status } from "./internal.js";
import { humanise, propertyHash } from "./model.js";
import { RegisterCreateRecoveryNotice, RegisterLink, RegisterPropertyPicker, StaffPicker, submitRegisterFilters, useRegisterMutation, useRegisterResource } from "./register-controls.js";

export interface RegisterProps {
  readonly operation: PropertyRegisterClient;
  readonly propertyClient: PropertyClient;
  readonly organisationId: string;
  readonly staff: readonly StaffMember[];
  readonly staffFailure?: string | undefined;
  readonly userId: string;
  readonly administrator: boolean;
  readonly navigate: FeatureProps["onNavigate"];
  readonly launch: FeatureProps["onLaunch"];
}

export interface ValuationSeed {
  readonly enquiryId?: string;
  readonly client?: { readonly id: string; readonly label: string };
  readonly property?: { readonly id: string; readonly address: string };
  readonly address?: string;
  readonly eircode?: string;
  readonly propertyType?: string;
  readonly purpose?: string;
}

export function valuationSubject(item: RegisterRecord): string {
  const supplied = item.data["suppliedSubject"];
  return item.subjectLabel ??
    (supplied ? registerText(registerObject(supplied)["address"]) : null) ??
    registerText(item.data["purpose"]) ?? "Valuation";
}

function stateLabel(item: RegisterRecord): string {
  return humanise(registerText(item.data["status"]) ?? "draft");
}

export function ValuationDirectory({ props }: { readonly props: RegisterProps }) {
  const [filter, setFilter] = useState<{ readonly status?: string; readonly assignedValuerId?: string; readonly updatedFrom?: string; readonly updatedTo?: string }>({});
  const [cursor, setCursor] = useState<readonly RegisterCursor[]>([]);
  const operation = props.operation;
  const read = useCallback(async (signal: AbortSignal) => {
    const value = registerObject(await operation("valuation.case.list", {
      ...filter, limit: 25, ...(cursor.length ? { after: cursor.at(-1) } : {}),
    }, { signal }));
    return { items: registerRecords(value["cases"]).map(registerRecord), next: parseRegisterCursor(value["next"]) };
  }, [operation, filter, cursor]);
  const { data, failure, loading, refresh } = useRegisterResource(read);
  return <>
    <form className="property-register-filters" onSubmit={(event) => { submitRegisterFilters(event, (values) => {
      const status = formText(values, "status"), assignedValuerId = formText(values, "assignedValuerId");
      const from = formText(values, "from"), to = formText(values, "to");
      setCursor([]);
      setFilter({ ...(status ? { status } : {}), ...(assignedValuerId ? { assignedValuerId } : {}), ...(from ? { updatedFrom: `${from}T00:00:00.000Z` } : {}), ...(to ? { updatedTo: `${to}T23:59:59.999Z` } : {}) });
    }); }}>
      <label>Status<select name="status"><option value="">Any status</option>
        {["draft", "in_review", "ready_to_issue", "issued", "amendment_in_progress", "cancelled"].map(status => <option key={status} value={status}>{humanise(status)}</option>)}
      </select></label>
      <label>Valuer<select name="assignedValuerId"><option value="">Any valuer</option>
        {props.staff.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
      </select></label>
      <label>Updated from<input name="from" type="date" /></label>
      <label>Updated to<input name="to" type="date" /></label>
      <button type="submit" className="secondary">Apply filters</button>
      <button type="reset" className="secondary" onClick={() => { setFilter({}); setCursor([]); }}>Clear</button>
    </form>
    {loading ? <Status message="Loading valuations…" /> : null}
    {failure ? <div><Status message={failure} error /><button type="button" className="secondary" onClick={refresh}>Try again</button></div> : null}
    {data ? data.items.length ? <ul className="property-register-rows">
      {data.items.map(item => <li key={item.id}>
        <RegisterLink href={registerRecordHash("valuations", props.organisationId, item.id)} navigate={props.navigate}>{valuationSubject(item)}</RegisterLink>
        <span>{item.clientLabel || registerText(item.data["purpose"])}</span>
        <span>{props.staff.find(member => member.id === item.data["assignedValuerId"])?.name ?? "Assigned valuer"}</span>
        <span>{stateLabel(item)}</span>
      </li>)}
    </ul> : <Status message="No valuations match these filters." /> : null}
    <div className="property-register-actions">
      {cursor.length ? <button type="button" className="secondary" onClick={() => { setCursor(current => current.slice(0, -1)); }}>Previous page</button> : null}
      {data?.next ? <button type="button" className="secondary" onClick={() => {
        const next = data.next;
        if (next) setCursor(current => [...current, next]);
      }}>Next page</button> : null}
    </div>
  </>;
}

export function ValuationForm({ props, record, seed, onDone }: {
  readonly props: RegisterProps;
  readonly record?: RegisterRecord;
  readonly seed?: ValuationSeed;
  readonly onDone: (id: string) => void;
}) {
  const mutation = useRegisterMutation(props.operation, record ? undefined : {
    userId: props.userId, organisationId: props.organisationId, operation: "valuation.case.create",
  });
  const data = record?.data ?? {};
  const rawSubject = data["suppliedSubject"];
  const subject = rawSubject ? registerObject(rawSubject) : {};
  const propertyId = registerText(data["propertyId"]) ?? seed?.property?.id;
  const clientId = registerText(data["clientPartyId"]) ?? seed?.client?.id;
  const [mode, setMode] = useState(propertyId ? "crm" : "off_file");
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const [clientPartyId, assignedValuerId, reviewerId, selectedPropertyId, address, purpose] =
      ["clientPartyId", "assignedValuerId", "reviewerId", "propertyId", "address", "purpose"].map(name => formText(values, name).trim());
    const originatingEnquiryId = registerText(data["originatingEnquiryId"]) ?? seed?.enquiryId;
    const operation = record ? "valuation.case.update" : "valuation.case.create";
    mutation.run(operation, () => {
      if (!clientPartyId || !assignedValuerId || !purpose || (mode === "crm" ? !selectedPropertyId : !address))
        throw new Error("Choose the client and valuer, then confirm the property and purpose.");
      const fields = {
        clientPartyId, assignedValuerId, purpose,
        reviewerId: reviewerId || null, originatingEnquiryId: originatingEnquiryId || null,
        propertyId: mode === "crm" ? selectedPropertyId : null,
        suppliedSubject: mode === "off_file"
          ? { address, eircode: formText(values, "eircode").trim() || null, propertyType: formText(values, "propertyType").trim() || null }
          : null,
      };
      return record ? { id: record.id, expectedRevision: record.revision, changes: fields } : fields;
    }, (result) => { onDone(registerRecord(result).id); }).catch(() => undefined);
  };
  return <form className="property-register-form" onSubmit={submit}>
    <fieldset disabled={mutation.busy} className="property-register-fields">
      <legend>Engagement</legend>
      <PartySearchPicker client={props.propertyClient} label="Client" name="clientPartyId" single initial={clientId ? [{ id: clientId, label: record?.clientLabel ?? seed?.client?.label ?? "Current client" }] : []} />
      <label>Purpose<input name="purpose" maxLength={2000} required defaultValue={registerText(data["purpose"]) ?? seed?.purpose ?? ""} /></label>
      <div className="property-register-grid">
        {props.administrator ? <>
          <StaffPicker label="Assigned valuer" name="assignedValuerId" staff={props.staff} value={registerText(data["assignedValuerId"]) ?? props.userId} required />
          <StaffPicker label="Second reviewer" name="reviewerId" staff={props.staff} value={registerText(data["reviewerId"]) ?? ""} />
        </> : <>
          <input type="hidden" name="assignedValuerId" value={registerText(data["assignedValuerId"]) ?? props.userId} />
          <input type="hidden" name="reviewerId" value={registerText(data["reviewerId"]) ?? ""} />
        </>}
      </div>
      {props.staffFailure ? <Status message={props.staffFailure} error /> : null}
    </fieldset>
    <fieldset disabled={mutation.busy} className="property-register-fields">
      <legend>Property being valued</legend>
      <label>Property source<select value={mode} onChange={(event) => { setMode(event.target.value); }}><option value="off_file">Enter property details</option><option value="crm">Use a property from CRM</option></select></label>
      {mode === "crm" ? <RegisterPropertyPicker client={props.propertyClient}
        {...(propertyId ? { initial: { id: propertyId, address: record?.subjectLabel ?? seed?.property?.address ?? "Current CRM property" } } : {})} /> : <>
        <label>Supplied address<input name="address" required maxLength={1500} defaultValue={registerText(subject["address"]) ?? seed?.address ?? ""} /></label>
        <div className="property-register-grid">
          <label>Eircode<input name="eircode" maxLength={20} defaultValue={registerText(subject["eircode"]) ?? seed?.eircode ?? ""} /></label>
          <label>Property type<input name="propertyType" maxLength={200} defaultValue={registerText(subject["propertyType"]) ?? seed?.propertyType ?? ""} /></label>
        </div>
      </>}
    </fieldset>
    {mutation.failure ? <Status message={mutation.failure} error /> : null}
    <RegisterCreateRecoveryNotice pending={mutation.recoveryPending} busy={mutation.busy} discard={mutation.discardRecovery} />
    <button type="submit" disabled={mutation.busy}>{mutation.busy ? "Saving…" : record ? "Save case details" : "Create valuation case"}</button>
  </form>;
}

function VersionSubmit({ props, record, subjectSnapshot, refresh }: {
  readonly props: RegisterProps; readonly record: RegisterRecord;
  readonly subjectSnapshot: Readonly<Record<string, unknown>>; readonly refresh: () => void;
}) {
  const mutation = useRegisterMutation(props.operation);
  const amendment = Boolean(record.data["issuedVersionId"]);
  const pending = record.pendingSubmission;
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const file = values.get("report");
    mutation.run("valuation.version.submit", async () => {
      if (!(file instanceof File) || !file.size) throw new Error("Choose the externally signed report PDF.");
      if (pending) {
        if (file.name !== pending["filename"]) throw new Error("Choose the same signed PDF to resume this submission.");
        return {
          valuationId: record.id, expectedCaseRevision: record.revision, filename: file.name,
          contentBase64: await encodeSignedReport(file), subjectSnapshot: pending["subjectSnapshot"],
          interestValued: pending["interestValued"], basis: pending["basis"], effectiveDate: pending["effectiveDate"],
          inspectionScope: pending["inspectionScope"], amountCents: pending["amountCents"],
          currency: pending["currency"], reportDate: pending["reportDate"], amendmentReason: pending["amendmentReason"],
        };
      }
      const amountCents = Math.round(Number(formText(values, "amount")) * 100);
      if (!formText(values, "amount") || !Number.isSafeInteger(amountCents)) throw new Error("Enter the confirmed valuation amount.");
      const amendmentReason = formText(values, "amendmentReason").trim();
      return {
        valuationId: record.id, expectedCaseRevision: record.revision, filename: file.name,
        contentBase64: await encodeSignedReport(file),
        subjectSnapshot,
        interestValued: formText(values, "interestValued").trim(), basis: formText(values, "basis").trim(),
        effectiveDate: formText(values, "effectiveDate"), inspectionScope: formText(values, "inspectionScope").trim(),
        amountCents, currency: formText(values, "currency").trim().toUpperCase(), reportDate: formText(values, "reportDate"),
        ...(amendmentReason ? { amendmentReason } : {}),
      };
    }, refresh).catch(() => undefined);
  };
  return <details className="property-register-section" open={pending ? true : undefined}>
    <summary>{pending ? "Resume signed report upload" : amendment ? "Submit signed amendment" : "Submit signed report"}</summary>
    <form className="property-register-form" onSubmit={submit}>
      <fieldset className="property-register-fields" disabled={mutation.busy}>
        <legend>Signed PDF and valuation details</legend>
        {pending ? <p>Select {registerText(pending["filename"]) ?? "the same PDF"} to resume. CRM has saved the valuation details.</p> : null}
        <label>Externally signed report<input name="report" type="file" accept=".pdf,application/pdf" required /></label>
        {pending ? null : <><div className="property-register-grid">
          <label>Interest valued<input name="interestValued" maxLength={1000} required /></label>
          <label>Basis of value<input name="basis" maxLength={1000} required /></label>
          <label>Effective date<input name="effectiveDate" type="date" required /></label>
          <label>Report date<input name="reportDate" type="date" required /></label>
          <label>Confirmed amount<input name="amount" type="number" step="0.01" required /></label>
          <label>Currency<input name="currency" defaultValue="EUR" pattern="[A-Za-z]{3}" maxLength={3} required /></label>
        </div>
        <label>Inspection scope<textarea name="inspectionScope" maxLength={2000} required /></label>
        {amendment ? <label>Reason for amendment<textarea name="amendmentReason" maxLength={2000} required /></label> : null}</>}
        <label className="confirm-field"><input type="checkbox" required />I confirm these details match the signed report.</label>
      </fieldset>
      {mutation.failure ? <Status message={mutation.failure} error /> : null}
      <button type="submit" disabled={mutation.busy}>{mutation.busy ? "Submitting…" : "Submit signed report"}</button>
    </form>
  </details>;
}

function VersionRow({ props, record, version, refresh }: {
  readonly props: RegisterProps; readonly record: RegisterRecord; readonly version: RegisterRecord; readonly refresh: () => void;
}) {
  const mutation = useRegisterMutation(props.operation);
  const [issue, setIssue] = useState(false);
  const [downloadFailure, setDownloadFailure] = useState("");
  const status = registerText(version.data["status"]);
  const current = record.data["currentVersionId"] === version.id;
  const canReview = current && status === "in_review" && record.data["reviewerId"] === props.userId;
  const canIssue = current && status === "ready_to_issue" && record.data["assignedValuerId"] === props.userId;
  const operationInput = { valuationId: record.id, versionId: version.id, expectedCaseRevision: record.revision, expectedVersionRevision: version.revision };
  const reviewReason = registerText(version.data["reviewReason"]);
  const download = async () => {
    setDownloadFailure("");
    try {
      const result = registerObject(await props.operation("valuation.version.download", { valuationId: record.id, versionId: version.id }));
      const filename = registerText(result["filename"]) ?? "Signed valuation.pdf";
      const base64 = registerText(result["contentBase64"]);
      if (!base64) throw new Error("The signed report is unavailable.");
      downloadSignedReport(filename, base64);
    } catch (error) { setDownloadFailure(errorMessage(error)); }
  };
  const ordinal = version.data["ordinal"];
  const amount = version.data["amountCents"];
  return <li className="property-register-version">
    <div><strong>{typeof ordinal === "number" ? `Version ${String(ordinal)}` : "Report"}</strong> · {stateLabel(version)}</div>
    <span>{registerText(version.data["effectiveDate"])}{typeof amount === "number" ? ` · ${registerText(version.data["currency"]) ?? ""} ${(amount / 100).toLocaleString("en-IE", { minimumFractionDigits: 2 })}` : ""}</span>
    {reviewReason ? <p>{reviewReason}</p> : null}
    <div className="property-register-actions">
      {version.data["signedReportDocumentId"] ? <button type="button" className="secondary" onClick={() => { download().catch(() => undefined); }}>Download signed report</button> : null}
      {canReview ? <button type="button" disabled={mutation.busy} onClick={() => { mutation.run("valuation.version.review", () => ({ ...operationInput, decision: "approved" }), refresh).catch(() => undefined); }}>Approve this version</button> : null}
      {canIssue ? <button type="button" disabled={mutation.busy} onClick={() => { setIssue(true); }}>Issue this version</button> : null}
    </div>
    {canReview ? <form className="property-register-actions" onSubmit={(event) => {
      event.preventDefault();
      const reason = formText(new FormData(event.currentTarget), "reason").trim();
      mutation.run("valuation.version.review", () => ({ ...operationInput, decision: "changes_requested", reason }), refresh).catch(() => undefined);
    }}><label>Changes requested<input name="reason" required maxLength={2000} /></label><button type="submit" className="secondary" disabled={mutation.busy}>Request changes</button></form> : null}
    <ConfirmDialog open={issue} title="Issue this signed valuation?" confirmLabel="Issue valuation" cancelLabel="Back" busy={mutation.busy} onClose={() => { setIssue(false); }} onConfirm={() => {
      mutation.run("valuation.version.issue", () => operationInput, () => { setIssue(false); refresh(); }).catch(() => undefined);
    }}>
      <p>CRM will record this exact signed report as the issued version.</p>
      {mutation.failure ? <Status message={mutation.failure} error /> : null}
    </ConfirmDialog>
    {downloadFailure || mutation.failure ? <Status message={downloadFailure || mutation.failure || ""} error /> : null}
  </li>;
}

export function ValuationDetail({ props, id }: { readonly props: RegisterProps; readonly id: string }) {
  const operation = props.operation;
  const read = useCallback(async (signal: AbortSignal) => {
    const [rawCase, rawVersions] = await Promise.all([
      operation("valuation.case.get", { id }, { signal }),
      operation("valuation.version.list", { valuationId: id }, { signal }),
    ]);
    const record = registerRecord(rawCase);
    if (record.id !== id) throw new Error("The CRM returned a different valuation case.");
    const versions = registerRecords(rawVersions).map(registerRecord);
    if (versions.some(version => version.data["valuationId"] !== id)) throw new Error("The CRM returned a version from another case.");
    return { record, versions };
  }, [id, operation]);
  const { data, failure, loading, refresh } = useRegisterResource(read);
  return loading ? <Status message="Loading valuation…" /> : failure ? <div><Status message={failure} error /><button type="button" className="secondary" onClick={refresh}>Try again</button></div>
    : data ? <ValuationCase key={data.record.revision} props={props} record={data.record} versions={data.versions} refresh={refresh} /> : null;
}

function ValuationCase({ props, record, versions, refresh }: {
  readonly props: RegisterProps; readonly record: RegisterRecord; readonly versions: readonly RegisterRecord[]; readonly refresh: () => void;
}) {
  const mutation = useRegisterMutation(props.operation);
  const [launchFailure, setLaunchFailure] = useState("");
  const propertyId = registerText(record.data["propertyId"]);
  const enquiryId = registerText(record.data["originatingEnquiryId"]);
  const canDraft = record.data["status"] !== "cancelled";
  const isValuer = record.data["assignedValuerId"] === props.userId;
  const currentVersion = versions.find(version => version.id === record.data["currentVersionId"]);
  const canSubmit = canDraft && isValuer && (!currentVersion || ["changes_requested", "issued", "superseded"].includes(registerText(currentVersion.data["status"]) ?? ""));
  return <>
    <PageHeader title={valuationSubject(record)} description={stateLabel(record)} />
    <dl className="property-register-summary">
      <div><dt>Client</dt><dd>{record.clientLabel ?? "CRM client"}</dd></div>
      <div><dt>Purpose</dt><dd>{registerText(record.data["purpose"])}</dd></div>
      <div><dt>Valuer</dt><dd>{props.staff.find(member => member.id === record.data["assignedValuerId"])?.name ?? "Assigned valuer"}</dd></div>
      <div><dt>Reviewer</dt><dd>{props.staff.find(member => member.id === record.data["reviewerId"])?.name ?? (record.data["reviewerId"] ? "Assigned reviewer" : "Unassigned")}</dd></div>
    </dl>
    <div className="property-register-actions">
      {propertyId ? <RegisterLink href={propertyHash(props.organisationId, propertyId)} navigate={props.navigate}>Open CRM property</RegisterLink> : null}
      {enquiryId ? <RegisterLink href={registerRecordHash("prospects", props.organisationId, enquiryId)} navigate={props.navigate}>Open prospect</RegisterLink> : null}
      {canDraft ? <button type="button" onClick={() => {
        setLaunchFailure("");
        props.launch({ intent: "valuation", valuationId: record.id }).catch((error: unknown) => { setLaunchFailure(errorMessage(error)); });
      }}>Start or resume private draft</button> : null}
    </div>
    {launchFailure ? <Status message={launchFailure} error /> : null}
    {(props.administrator || isValuer) && canDraft && versions.length === 0
      ? <details className="property-register-section"><summary>Edit valuation case</summary><ValuationForm props={props} record={record} onDone={refresh} /></details>
      : props.administrator && canDraft ? <details className="property-register-section"><summary>Manage case assignment</summary>
        <form className="property-register-actions" onSubmit={(event) => {
          event.preventDefault();
          const values = new FormData(event.currentTarget);
          const assignedValuerId = formText(values, "assignedValuerId");
          const reviewerId = formText(values, "reviewerId") || null;
          mutation.run("valuation.case.update", () => ({ id: record.id, expectedRevision: record.revision, changes: { assignedValuerId, reviewerId } }), refresh).catch(() => undefined);
        }}>
          <StaffPicker label="Assigned valuer" name="assignedValuerId" staff={props.staff} value={registerText(record.data["assignedValuerId"]) ?? ""} required />
          <StaffPicker label="Second reviewer" name="reviewerId" staff={props.staff} value={registerText(record.data["reviewerId"]) ?? ""} />
          <button type="submit" disabled={mutation.busy}>Save assignment</button>
        </form>
      </details> : null}
    {canSubmit ? record.subjectSnapshot ? <VersionSubmit props={props} record={record} subjectSnapshot={record.subjectSnapshot} refresh={refresh} />
      : <div><Status message="The property snapshot is unavailable. Refresh the case before submitting." error /><button type="button" className="secondary" onClick={refresh}>Refresh case</button></div> : null}
    <section className="property-register-section">
      <h2>Report versions</h2>
      {versions.length ? <ul className="property-register-versions">{versions.map(version => <VersionRow key={version.id} props={props} record={record} version={version} refresh={refresh} />)}</ul>
        : <Status message="No signed reports have been submitted." />}
    </section>
    {(props.administrator || isValuer) && canDraft && !record.data["issuedVersionId"] ? <details className="property-register-section">
      <summary>Cancel unissued case</summary>
      <form className="property-register-actions" onSubmit={(event) => {
        event.preventDefault();
        const reason = formText(new FormData(event.currentTarget), "reason").trim();
        mutation.run("valuation.case.cancel", () => ({ id: record.id, expectedRevision: record.revision, reason }), refresh).catch(() => undefined);
      }}>
        <label>Cancellation reason<input name="reason" maxLength={2000} required /></label>
        <button type="submit" className="secondary" disabled={mutation.busy}>Confirm cancellation</button>
      </form>
    </details> : null}
    {mutation.failure ? <Status message={mutation.failure} error /> : null}
  </>;
}
