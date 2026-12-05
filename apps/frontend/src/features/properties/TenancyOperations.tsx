import { useCallback, useState } from "react";
import {
  registerObject, registerRecord, registerRecords, registerText, type PropertyRegisterClient, type RegisterRecord,
} from "../../adapters/property-register-client.js";
import type { StaffMember } from "../../adapters/people-client.js";
import { formText, Status } from "./internal.js";
import { humanise } from "./model.js";
import { StaffPicker, useRegisterMutation, useRegisterResource } from "./register-controls.js";
import { RepairQuoteReview } from "./RepairQuoteReview.js";

type Props = {
  readonly tenancy: RegisterRecord;
  readonly operation: PropertyRegisterClient;
  readonly administrator: boolean;
  readonly staff: readonly StaffMember[];
};
type DiaryCursor = { readonly dueDate: string; readonly id: string };

function readCase(value: unknown) {
  return { ...registerRecord(value), diaryStatus: registerText(registerObject(value)["diaryStatus"]) };
}

function readCursor(value: unknown): DiaryCursor | undefined {
  if (value === null) return undefined;
  const cursor = registerObject(value);
  const dueDate = registerText(cursor["dueDate"]), id = registerText(cursor["id"]);
  if (!dueDate || !id) throw new Error("The CRM returned an invalid diary cursor.");
  return { dueDate, id };
}

export function TenancyOperations(props: Props) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Repairs and inspections</summary>
    {open ? <TenancyDiary {...props} /> : null}
  </details>;
}

function TenancyDiary({ tenancy, operation, staff, administrator }: Props) {
  const [after, setAfter] = useState<DiaryCursor>();
  const commencement = registerText(tenancy.data["commencementDate"]) ?? undefined;
  const load = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("managed_tenancy.cases.list", {
      tenancyId: tenancy.id, ...(after ? { after } : {}), limit: 30,
    }, { signal }));
    return { records: registerRecords(result["records"]).map(readCase), next: readCursor(result["next"]) };
  }, [after, operation, tenancy.id]);
  const cases = useRegisterResource(load);
  const create = useRegisterMutation(operation);
  const mutation = useRegisterMutation(operation);
  return <>
    {cases.loading ? <Status message="Loading tenancy diary…" /> : null}
    {cases.failure ? <div>
      <Status message={cases.failure} error />
      <button type="button" className="secondary" onClick={cases.refresh}>Retry</button>
    </div> : null}
    {cases.data?.records.length ? <ul>
      {cases.data.records.map(record => <li key={record.id}>
        <DiaryCase record={record} commencement={commencement} mutation={mutation} refresh={cases.refresh}
          staff={staff} administrator={administrator} operation={operation} tenancyRevision={tenancy.revision} />
      </li>)}
    </ul> : cases.data ? <Status message="No cases in this diary." /> : null}
    {mutation.failure ? <Status message={mutation.failure} error /> : null}
    {after ? <button type="button" className="secondary" onClick={() => { setAfter(undefined); }}>First case page</button> : null}
    {cases.data?.next ? <button type="button" className="secondary" onClick={() => { setAfter(cases.data?.next); }}>Next cases</button> : null}
    <form onSubmit={event => {
      event.preventDefault();
      const element = event.currentTarget;
      const fields = new FormData(element);
      create.run("managed_tenancy.cases.create", () => ({
        tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision,
        caseKind: formText(fields, "caseKind"), title: formText(fields, "title"),
        notes: formText(fields, "notes") || null, priority: formText(fields, "priority"), dueDate: formText(fields, "dueDate"),
      }), () => {
        element.reset();
        setAfter(undefined);
        cases.refresh();
      }).catch(() => undefined);
    }}>
      <fieldset disabled={create.busy}>
        <legend>New tenancy case</legend>
        <label>Case type <select name="caseKind" defaultValue="repair">
          <option value="repair">Repair</option><option value="inspection">Inspection</option>
        </select></label>
        <label>Case title <input name="title" maxLength={160} required /></label>
        <label>Priority <select name="priority" defaultValue="routine">
          <option value="routine">Routine</option><option value="urgent">Urgent</option>
        </select></label>
        <label>Due date <input type="date" name="dueDate" min={commencement} required /></label>
        <label>Internal case notes <textarea name="notes" maxLength={4000} /></label>
        <p>Keep notes about the property and work. Leave out personal and contact details.</p>
        <Status message={create.failure ?? ""} error={Boolean(create.failure)} />
        <button type="submit" className="secondary">Open tenancy case</button>
      </fieldset>
    </form>
  </>;
}

function DiaryCase({ record, commencement, mutation, refresh, staff, administrator, operation, tenancyRevision }: {
  readonly record: ReturnType<typeof readCase>;
  readonly commencement: string | undefined;
  readonly mutation: ReturnType<typeof useRegisterMutation>;
  readonly refresh: () => void;
  readonly staff: readonly StaffMember[];
  readonly administrator: boolean;
  readonly operation: PropertyRegisterClient;
  readonly tenancyRevision: number;
}) {
  const status = registerText(record.data["status"]);
  const appointment = registerText(record.data["scheduledDate"]);
  const closure = record.data["closure"] ? registerObject(record.data["closure"]) : null;
  const inspection = record.data["caseKind"] === "inspection";
  const inspector = registerText(record.data["assignedInspectorId"]);
  const checklist = record.data["inspectionChecklist"] ? registerObject(record.data["inspectionChecklist"]) : null;
  return <details>
    <summary>
      <strong>{registerText(record.data["title"])}</strong>{" · "}
      {humanise(registerText(record.data["caseKind"]) ?? "")}{" · "}
      {humanise(registerText(record.data["priority"]) ?? "")}{" · "}
      {humanise(record.diaryStatus ?? "")}
    </summary>
    {administrator && record.data["caseKind"] === "repair"
      ? <RepairQuoteReview repair={record} tenancyRevision={tenancyRevision} operation={operation} /> : null}
    <dl>
      <dt>Case status</dt><dd>{humanise(status ?? "")}</dd>
      <dt>Due date</dt><dd>{registerText(record.data["dueDate"])}</dd>
      {appointment ? <><dt>Appointment date</dt><dd>{appointment}</dd></> : null}
      {inspector ? <><dt>Assigned inspector</dt><dd>{staff.find(member => member.id === inspector)?.name ?? "Assigned staff member"}</dd></> : null}
      {record.data["notes"] ? <><dt>Internal notes</dt><dd>{registerText(record.data["notes"])}</dd></> : null}
      {closure ? <>
        <dt>Outcome date</dt><dd>{registerText(closure["occurredOn"])}</dd>
        <dt>Outcome note</dt><dd>{registerText(closure["note"])}</dd>
      </> : null}
      {checklist ? ([
        ["condition", "Property condition"], ["safetyConcerns", "Visible safety concerns"], ["repairs", "Repairs needed"],
      ] as const).map(([field, label]) => <div key={field}>
        <dt>{label}</dt><dd>{humanise(registerText(checklist[field]) ?? "")}</dd>
      </div>) : null}
    </dl>
    {administrator && inspection && status === "scheduled" ? <form onSubmit={event => {
      event.preventDefault();
      const inspectorId = formText(new FormData(event.currentTarget), "inspectorId") || null;
      mutation.run("managed_tenancy.cases.assign_inspector", () => ({
        id: record.id, expectedRevision: record.revision, inspectorId,
      }), refresh).catch(() => undefined);
    }}>
      <fieldset disabled={mutation.busy}>
        <legend>Inspection assignment</legend>
        <StaffPicker label="Inspector" name="inspectorId" value={inspector ?? ""} staff={staff} />
        <button type="submit" className="secondary">Save inspector</button>
      </fieldset>
    </form> : null}
    {status === "open" || status === "scheduled" ? <>
      <form onSubmit={event => {
        event.preventDefault();
        const scheduledDate = formText(new FormData(event.currentTarget), "scheduledDate");
        mutation.run("managed_tenancy.cases.update", () => ({
          id: record.id, expectedRevision: record.revision, action: "schedule", scheduledDate,
        }), refresh).catch(() => undefined);
      }}>
        <fieldset disabled={mutation.busy}>
          <legend>Appointment</legend>
          <label>Appointment date <input type="date" name="scheduledDate" min={commencement} defaultValue={appointment ?? ""} required /></label>
          <button type="submit" className="secondary">Save appointment date</button>
        </fieldset>
      </form>
      <form onSubmit={event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        mutation.run("managed_tenancy.cases.update", () => ({
          id: record.id, expectedRevision: record.revision, action: formText(fields, "action"),
          occurredOn: formText(fields, "occurredOn"), note: formText(fields, "note"),
        }), refresh).catch(() => undefined);
      }}>
        <fieldset disabled={mutation.busy}>
          <legend>Record outcome</legend>
          <label>Outcome <select name="action" defaultValue={inspector ? "cancel" : "complete"}>
            {inspector ? null : <option value="complete">Completed</option>}<option value="cancel">Cancelled</option>
          </select></label>
          <label>Outcome date <input type="date" name="occurredOn" min={commencement} required /></label>
          <label>Outcome note <textarea name="note" maxLength={2000} required /></label>
          <button type="submit" className="secondary">Close case</button>
        </fieldset>
      </form>
    </> : null}
  </details>;
}
