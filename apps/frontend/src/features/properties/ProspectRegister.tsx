import { useCallback, useState, type SubmitEvent } from "react";
import { type RegisterCursor, type ValuationEnquiryPrefill, parseRegisterCursor, registerObject, registerRecord, registerRecords, registerText } from "../../adapters/property-register-client.js";
import { registerRecordHash } from "../../contracts/property-register-route.js";
import { localDateTimeInputIso, localDateTimeInputValue } from "../../shared/date-time.js";
import { PageHeader } from "../../shared/PageHeader.js";
import { PartySearchPicker } from "./DealActions.js";
import { formText, Status } from "./internal.js";
import { humanise, propertyHash } from "./model.js";
import { RegisterCreateRecoveryNotice, RegisterLink, RegisterPropertyPicker, StaffPicker, submitRegisterFilters, useRegisterMutation, useRegisterResource } from "./register-controls.js";
import { type RegisterProps, type ValuationSeed, ValuationForm, valuationSubject } from "./ValuationRegister.js";

const statuses = ["new", "assigned", "contacted", "qualified", "closed", "spam"] as const;
const nextStatuses: Readonly<Record<string, readonly string[]>> = {
  new: ["assigned", "closed", "spam"],
  assigned: ["contacted", "closed", "spam"],
  contacted: ["qualified", "closed", "spam"],
  qualified: ["closed"],
  closed: [],
  spam: [],
};

function objectOrEmpty(value: unknown) {
  return value ? registerObject(value) : {};
}

export function prospectView(value: unknown) {
  const view = registerObject(value);
  return {
    prospect: registerRecord(view["prospect"]),
    contact: objectOrEmpty(view["contact"]),
    property: objectOrEmpty(view["property"]),
    instruction: objectOrEmpty(view["instruction"]),
    task: view["nextFollowUp"] ? registerRecord(view["nextFollowUp"]) : undefined,
  };
}

type ProspectView = ReturnType<typeof prospectView>;

function partyLabel(view: ProspectView) {
  const party = objectOrEmpty(view.contact["data"]);
  const submitted = objectOrEmpty(view.prospect.data["submittedContact"] ?? view.prospect.data["unresolvedIdentity"]);
  return registerText(view.contact["name"]) ?? registerText(view.contact["displayName"]) ?? registerText(party["displayName"]) ??
    registerText(party["legalName"]) ?? registerText(party["name"]) ?? registerText(submitted["displayName"]);
}

export function prospectSubject(view: ProspectView) {
  const submitted = objectOrEmpty(view.prospect.data["submittedProperty"]);
  return registerText(submitted["address"]) ?? linkedAddress(view) ??
    registerText(view.prospect.data["extractedRequest"]) ?? partyLabel(view) ?? "Valuation enquiry";
}

function linkedAddress(view: ProspectView) {
  const address = view.property["address"];
  if (typeof address === "string") return address;
  if (!address) return null;
  const value = registerObject(address);
  const lines = value["lines"];
  return [
    ...(Array.isArray(lines) ? lines.map(registerText) : []),
    registerText(value["townOrCity"]), registerText(value["countyOrRegion"]),
  ].filter(Boolean).join(", ") || null;
}

function prospectStatus(view: ProspectView) {
  const instruction = registerText(view.instruction["status"]) ?? registerText(objectOrEmpty(view.instruction["data"])["status"]);
  if (instruction === "draft") return "Draft instruction created";
  if (instruction) return humanise(instruction);
  return humanise(registerText(view.prospect.data["status"]) ?? "new");
}

export function ProspectDirectory({ props }: { readonly props: RegisterProps }) {
  const [filter, setFilter] = useState<{ readonly status?: string; readonly assignedAgentId?: string; readonly query?: string }>({});
  const [cursor, setCursor] = useState<readonly RegisterCursor[]>([]);
  const operation = props.operation;
  const read = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("prospect.list", {
      ...filter, limit: 25, ...(cursor.length ? { after: cursor.at(-1) } : {}),
    }, { signal }));
    return { items: registerRecords(result["prospects"]).map(prospectView), next: parseRegisterCursor(result["next"]) };
  }, [operation, filter, cursor]);
  const { data, failure, loading, refresh } = useRegisterResource(read);
  return <>
    <form className="property-register-filters" onSubmit={(event) => { submitRegisterFilters(event, (values) => {
      const status = formText(values, "status"), assignedAgentId = formText(values, "assignedAgentId");
      const query = formText(values, "query").trim();
      setCursor([]);
      setFilter({ ...(status ? { status } : {}), ...(assignedAgentId ? { assignedAgentId } : {}), ...(query ? { query } : {}) });
    }); }}>
      <label>Search prospects<input type="search" name="query" maxLength={200} /></label>
      <label>Status<select name="status"><option value="">Any status</option>{statuses.map(status => <option key={status} value={status}>{humanise(status)}</option>)}</select></label>
      <label>Agent<select name="assignedAgentId"><option value="">Any agent</option>{props.staff.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label>
      <button type="submit" className="secondary">Apply filters</button>
      <button type="reset" className="secondary" onClick={() => { setFilter({}); setCursor([]); }}>Clear</button>
    </form>
    {loading ? <Status message="Loading prospects…" /> : null}
    {failure ? <div><Status message={failure} error /><button type="button" className="secondary" onClick={refresh}>Try again</button></div> : null}
    {data ? data.items.length ? <ul className="property-register-rows">
      {data.items.map(item => <li key={item.prospect.id}>
        <div><RegisterLink href={registerRecordHash("prospects", props.organisationId, item.prospect.id)} navigate={props.navigate}>{prospectSubject(item)}</RegisterLink><small>{partyLabel(item) ?? "Contact to confirm"}</small></div>
        <span>{props.staff.find(member => member.id === item.prospect.data["assignedAgentId"])?.name ?? (item.prospect.data["assignedAgentId"] ? "Assigned" : "Unassigned")}</span>
        <span>{prospectStatus(item)}</span>
        <span>{taskLabel(item) ?? "No follow-up set"}</span>
      </li>)}
    </ul> : <Status message="No prospects match these filters." /> : null}
    <div className="property-register-actions">
      {cursor.length ? <button type="button" className="secondary" onClick={() => { setCursor(current => current.slice(0, -1)); }}>Previous page</button> : null}
      {data?.next ? <button type="button" className="secondary" onClick={() => {
        const next = data.next;
        if (next) setCursor(current => [...current, next]);
      }}>Next page</button> : null}
    </div>
  </>;
}

function taskLabel(view: ProspectView) {
  const dueAt = registerText(view.task?.data["dueAt"]);
  const title = registerText(view.task?.data["title"]);
  if (!title) return null;
  return dueAt ? `${title} · ${new Date(dueAt).toLocaleDateString("en-IE")}` : title;
}

export function ProspectForm({ props, view, property, prefill, onDone }: {
  readonly props: RegisterProps; readonly view?: ProspectView;
  readonly property?: { readonly id: string; readonly address: string };
  readonly prefill?: ValuationEnquiryPrefill;
  readonly onDone: (id: string) => void;
}) {
  const mutation = useRegisterMutation(props.operation, view ? undefined : {
    userId: props.userId, organisationId: props.organisationId, operation: "prospect.save",
  });
  const data = view?.prospect.data ?? {};
  const submitted = objectOrEmpty(data["submittedProperty"]);
  const contact = objectOrEmpty(data["submittedContact"] ?? data["unresolvedIdentity"]);
  const propertyId = registerText(data["propertyId"]) ?? property?.id ?? prefill?.propertyId;
  const clientId = registerText(data["contactPartyId"]);
  const status = registerText(data["status"]) ?? "new";
  const [nextStatus, setNextStatus] = useState(status);
  const [followUp, setFollowUp] = useState(false);
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const field = (name: string) => formText(values, name).trim() || null;
    const address = field("address");
    const selectedContact = field("contactPartyId");
    const identity = { displayName: field("displayName"), email: field("email"), telephone: field("telephone") };
    const hasIdentity = Boolean(identity.displayName || identity.email || identity.telephone);
    const title = field("taskTitle");
    const changes = {
      contactPartyId: selectedContact,
      unresolvedIdentity: !selectedContact && hasIdentity ? identity : null,
      submittedContact: hasIdentity ? identity : null,
      ...(address ? { submittedProperty: { address, eircode: field("eircode"), propertyType: field("propertyType") } } : {}),
      propertyId: field("propertyId"), valuationPurpose: field("purpose"), extractedRequest: field("notes"),
      assignedAgentId: field("assignedAgentId"), nextAction: field("nextAction"),
    };
    const task = view?.task;
    mutation.run("prospect.save", () => {
      if (!view && !address && !changes.propertyId) throw new Error("Enter a supplied address or choose a CRM property.");
      const taskInput = followUp && title ? {
        ...(task ? { mode: "update", taskId: task.id, expectedRevision: task.revision, status: field("taskStatus") ?? "open" } : { mode: "create" }),
        title, description: field("taskDescription"), assignedTo: field("taskAssignee"),
        dueAt: localDateTimeInputIso(field("dueAt") ?? "", registerText(task?.data["dueAt"])),
      } : undefined;
      return view ? {
      mode: "update", id: view.prospect.id, expectedRevision: view.prospect.revision,
      changes: {
        ...changes,
        ...(nextStatus !== status ? { status: nextStatus } : {}),
        ...(nextStatus === "closed" ? { closureOutcome: field("closureOutcome"), closureReason: field("closureReason") } : {}),
      },
      ...(taskInput ? { followUp: taskInput } : {}),
    } : {
      mode: "create", sourceChannel: field("sourceChannel"), ...changes, ...(taskInput ? { followUp: taskInput } : {}),
      ...(!address ? { submittedProperty: null } : {}),
      };
    }, (result) => { onDone(prospectView(result).prospect.id); }).catch(() => undefined);
  };
  return <form className="property-register-form" onSubmit={submit}>
    <fieldset disabled={mutation.busy} className="property-register-fields">
      <legend>Contact and property</legend>
      <PartySearchPicker client={props.propertyClient} label="Contact" name="contactPartyId" single initial={clientId ? [{ id: clientId, label: view ? partyLabel(view) ?? "Current contact" : "Current contact" }] : []} />
      <div className="property-register-grid">
        <label>Submitted name<input name="displayName" maxLength={200} defaultValue={registerText(contact["displayName"]) ?? ""} /></label>
        <label>Submitted email<input name="email" type="email" maxLength={254} defaultValue={registerText(contact["email"]) ?? ""} /></label>
        <label>Submitted phone<input name="telephone" type="tel" maxLength={100} defaultValue={registerText(contact["telephone"]) ?? ""} /></label>
        {view ? null : <label>Source<select name="sourceChannel"><option value="telephone">Telephone</option><option value="walk_in">Walk-in</option><option value="google_email">Google email</option><option value="microsoft_email">Microsoft email</option><option value="other">Other</option></select></label>}
      </div>
      <RegisterPropertyPicker client={props.propertyClient} {...(propertyId ? {
        initial: { id: propertyId, address: (view ? linkedAddress(view) : null) ?? property?.address ?? prefill?.address ?? "Current CRM property" },
      } : {})} />
      <label>Submitted address<input name="address" maxLength={1500} defaultValue={registerText(submitted["address"]) ?? prefill?.address ?? ""} /></label>
      <div className="property-register-grid">
        <label>Eircode<input name="eircode" maxLength={20} defaultValue={registerText(submitted["eircode"]) ?? prefill?.eircode ?? ""} /></label>
        <label>Property type<input name="propertyType" maxLength={200} defaultValue={registerText(submitted["propertyType"]) ?? prefill?.propertyType ?? ""} /></label>
      </div>
      <label>Valuation purpose<input name="purpose" maxLength={500} defaultValue={registerText(data["valuationPurpose"]) ?? prefill?.purpose?.slice(0, 500) ?? ""} /></label>
      <label>Request notes<textarea name="notes" defaultValue={registerText(data["extractedRequest"]) ?? ""} /></label>
    </fieldset>
    <fieldset disabled={mutation.busy} className="property-register-fields">
      <legend>Assignment and follow-up</legend>
      <div className="property-register-grid">
        <StaffPicker staff={props.staff} label="Assigned agent" name="assignedAgentId" value={registerText(data["assignedAgentId"]) ?? ""} />
        {view ? <label>Status<select name="status" value={nextStatus} onChange={(event) => { setNextStatus(event.target.value); }}>
          {[status, ...(nextStatuses[status] ?? [])].map(option => <option key={option} value={option}>{humanise(option)}</option>)}
        </select></label> : null}
      </div>
      {props.staffFailure ? <Status message={props.staffFailure} error /> : null}
      {nextStatus === "closed" ? <>
        <label>Outcome<select name="closureOutcome" defaultValue={registerText(data["closureOutcome"]) ?? ""}><option value="">Choose outcome</option>
          {["instruction_created", "valuation_created", "not_proceeding", "lost", "duplicate", "other"].map(option => <option key={option} value={option}>{humanise(option)}</option>)}
        </select></label>
        <label>Closure reason<input name="closureReason" maxLength={1000} defaultValue={registerText(data["closureReason"]) ?? ""} /></label>
      </> : null}
      <label>Next action<input name="nextAction" maxLength={2000} defaultValue={registerText(data["nextAction"]) ?? ""} /></label>
      <label className="confirm-field"><input type="checkbox" checked={followUp} onChange={(event) => { setFollowUp(event.target.checked); }} />{view?.task ? "Change dated follow-up" : "Set a dated follow-up"}</label>
      {followUp ? <>
        <label>Task title<input name="taskTitle" required maxLength={300} defaultValue={registerText(view?.task?.data["title"]) ?? ""} /></label>
        <label>Task details<textarea name="taskDescription" defaultValue={registerText(view?.task?.data["description"]) ?? ""} /></label>
        <div className="property-register-grid">
          <StaffPicker staff={props.staff} label="Task assignee" name="taskAssignee" value={registerText(view?.task?.data["assignedTo"]) ?? ""} />
          <label>Due<input name="dueAt" type="datetime-local" required defaultValue={localDateTimeInputValue(registerText(view?.task?.data["dueAt"]))} /></label>
          {view?.task ? <label>Task status<select name="taskStatus" defaultValue={registerText(view.task.data["status"]) ?? "open"}>
            {["open", "in_progress", "completed", "cancelled"].map(option => <option key={option} value={option}>{humanise(option)}</option>)}
          </select></label> : null}
        </div>
      </> : null}
    </fieldset>
    {mutation.failure ? <Status message={mutation.failure} error /> : null}
    <RegisterCreateRecoveryNotice pending={mutation.recoveryPending} busy={mutation.busy} discard={mutation.discardRecovery} />
    <button type="submit" disabled={mutation.busy}>{mutation.busy ? "Saving…" : view ? "Save prospect" : "Save valuation enquiry"}</button>
  </form>;
}

function ConvertProspect({ props, view, refresh }: { readonly props: RegisterProps; readonly view: ProspectView; readonly refresh: () => void }) {
  const mutation = useRegisterMutation(props.operation);
  const prospect = view.prospect;
  const clientId = registerText(prospect.data["contactPartyId"]);
  const existingPropertyId = registerText(prospect.data["propertyId"]);
  const [mode, setMode] = useState("existing");
  const [service, setService] = useState("sale");
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const field = (name: string) => formText(values, name).trim();
    const propertyId = field("propertyId");
    const clientPartyIds = values.getAll("clientPartyId").filter((id): id is string => typeof id === "string" && id.length > 0);
    mutation.run("prospect.convert", () => {
      if (!clientPartyIds.length || !field("assignedAgentId") || (mode === "existing" && !propertyId))
        throw new Error("Confirm the property, client and assigned agent before creating the instruction.");
      return {
        id: prospect.id,
        expectedRevision: prospect.revision,
        property: mode === "existing" ? { mode, propertyId } : { mode, address: field("address"), category: field("category") },
        instruction: {
          serviceType: service, ...(service === "sale" ? { saleMethod: field("saleMethod") } : {}),
          clientPartyIds, assignedAgentId: field("assignedAgentId"), branchLabel: field("branchLabel") || null, agencyArrangement: field("agencyArrangement"),
        },
      };
    }, refresh).catch(() => undefined);
  };
  return <details className="property-register-section">
    <summary>Convert to an instruction</summary>
    <form className="property-register-form" onSubmit={submit}>
      <fieldset className="property-register-fields" disabled={mutation.busy}>
        <legend>Property and draft instruction</legend>
        {existingPropertyId ? <p>CRM property · {linkedAddress(view) ?? prospectSubject(view)}<input name="propertyId" type="hidden" value={existingPropertyId} /></p> :
          <label>Property source<select value={mode} onChange={(event) => { setMode(event.target.value); }}><option value="existing">Select CRM property</option><option value="create">Create a property</option></select></label>}
        {existingPropertyId ? null : mode === "existing" ? <RegisterPropertyPicker client={props.propertyClient} /> :
          <div className="property-register-grid">
            <label>Property address<input name="address" defaultValue={registerText(objectOrEmpty(prospect.data["submittedProperty"])["address"]) ?? ""} maxLength={1500} required /></label>
            <label>Property category<select name="category"><option value="residential">Residential</option><option value="commercial">Commercial</option><option value="agricultural_land">Land</option><option value="development">Development</option></select></label>
          </div>}
        <PartySearchPicker client={props.propertyClient} label="Clients" name="clientPartyId" initial={clientId ? [{ id: clientId, label: partyLabel(view) ?? "Current contact" }] : []} />
        <div className="property-register-grid">
          <StaffPicker staff={props.staff} label="Assigned agent" name="assignedAgentId" value={registerText(prospect.data["assignedAgentId"]) ?? props.userId} required />
          <label>Service<select value={service} onChange={(event) => { setService(event.target.value); }}><option value="sale">Sale</option><option value="letting">Letting</option></select></label>
          {service === "sale" ? <label>Sale method<select name="saleMethod"><option value="private_treaty">Private treaty</option><option value="auction_external">Auction</option><option value="tender_external">Tender</option></select></label> : null}
          <label>Agency arrangement<select name="agencyArrangement"><option value="sole">Sole</option><option value="joint">Joint</option><option value="multiple">Multiple</option></select></label>
          <label>Branch<input name="branchLabel" maxLength={200} /></label>
        </div>
        <label className="confirm-field"><input type="checkbox" required />I confirm the property, clients and instruction details.</label>
      </fieldset>
      {mutation.failure ? <Status message={mutation.failure} error /> : null}
      <button type="submit" disabled={mutation.busy}>{mutation.busy ? "Creating…" : "Create draft instruction"}</button>
    </form>
  </details>;
}

export function ProspectDetail({ props, id }: { readonly props: RegisterProps; readonly id: string }) {
  const operation = props.operation;
  const read = useCallback(async (signal: AbortSignal) => {
    const result = prospectView(await operation("prospect.get", { id }, { signal }));
    if (result.prospect.id !== id) throw new Error("The CRM returned a different prospect.");
    return result;
  }, [id, operation]);
  const { data, failure, loading, refresh } = useRegisterResource(read);
  return loading ? <Status message="Loading prospect…" /> :
    failure ? <div><Status message={failure} error /><button type="button" className="secondary" onClick={refresh}>Try again</button></div> :
    data ? <ProspectCase key={data.prospect.revision} props={props} view={data} refresh={refresh} /> : null;
}

function ProspectCase({ props, view, refresh }: {
  readonly props: RegisterProps; readonly view: ProspectView; readonly refresh: () => void;
}) {
  const { prospect } = view;
  const propertyId = registerText(prospect.data["propertyId"]);
  const instructionId = registerText(prospect.data["instructionId"]);
  const clientId = registerText(prospect.data["contactPartyId"]);
  const submitted = objectOrEmpty(prospect.data["submittedProperty"]);
  const address = registerText(submitted["address"]), eircode = registerText(submitted["eircode"]);
  const propertyType = registerText(submitted["propertyType"]), purpose = registerText(prospect.data["valuationPurpose"]);
  const operation = props.operation;
  const readValuations = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("valuation.case.list", { originatingEnquiryId: prospect.id, limit: 25 }, { signal }));
    return registerRecords(result["cases"]).map(registerRecord);
  }, [operation, prospect.id]);
  const valuations = useRegisterResource(readValuations);
  const valuationSeed: ValuationSeed = {
    enquiryId: prospect.id,
    ...(clientId ? { client: { id: clientId, label: partyLabel(view) ?? "Current contact" } } : {}),
    ...(propertyId ? { property: { id: propertyId, address: linkedAddress(view) ?? prospectSubject(view) } } : {}),
    ...(address ? { address } : {}), ...(eircode ? { eircode } : {}),
    ...(propertyType ? { propertyType } : {}), ...(purpose ? { purpose } : {}),
  };
  return <>
    <PageHeader title={prospectSubject(view)} description={prospectStatus(view)} />
    <dl className="property-register-summary">
      <div><dt>Contact</dt><dd>{partyLabel(view) ?? "Contact to confirm"}</dd></div>
      <div><dt>Assigned agent</dt><dd>{props.staff.find(item => item.id === prospect.data["assignedAgentId"])?.name ?? (prospect.data["assignedAgentId"] ? "Assigned" : "Unassigned")}</dd></div>
      <div><dt>Follow-up</dt><dd>{taskLabel(view) ?? registerText(prospect.data["nextAction"]) ?? "No follow-up set"}</dd></div>
    </dl>
    {propertyId ? <div className="property-register-actions">
      <RegisterLink href={propertyHash(props.organisationId, propertyId, instructionId)} navigate={props.navigate}>{instructionId ? "Open instruction" : "Open CRM property"}</RegisterLink>
    </div> : null}
    <details className="property-register-section"><summary>Edit prospect and follow-up</summary>
      <ProspectForm props={props} view={view} onDone={refresh} />
    </details>
    {prospect.data["status"] === "qualified" && !instructionId ? <ConvertProspect props={props} view={view} refresh={refresh} /> : null}
    <section className="property-register-section">
      <h2>Valuation cases</h2>
      {valuations.loading ? <Status message="Loading valuation cases…" /> : null}
      {valuations.failure ? <Status message={valuations.failure} error /> : null}
      {valuations.data?.length ? <ul className="property-register-related">{valuations.data.map(item => <li key={item.id}>
        <RegisterLink href={registerRecordHash("valuations", props.organisationId, item.id)} navigate={props.navigate}>{valuationSubject(item)}</RegisterLink>
        <span>{humanise(registerText(item.data["status"]) ?? "draft")}</span>
      </li>)}</ul> : null}
      {prospect.data["status"] !== "spam" ? <details><summary>Open a formal valuation case</summary>
        <ValuationForm props={props} seed={valuationSeed} onDone={(id) => { props.navigate(registerRecordHash("valuations", props.organisationId, id)); }} />
      </details> : null}
    </section>
  </>;
}
