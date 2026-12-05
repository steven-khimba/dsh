import { useCallback, useState } from "react";
import { registerObject, registerRecords, registerText, type PropertyRegisterClient, type RegisterRecord } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { humanise } from "./model.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

type Row = ReturnType<typeof registerObject>;
const declaration = "I verified this registration cycle and deadline against the RTB account or source records.";

export function ResidentialRegistrations({ tenancy, documents, operation }: {
  readonly tenancy: RegisterRecord;
  readonly documents: readonly Row[];
  readonly operation: PropertyRegisterClient;
}) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Track RTB registration</summary>
    {open ? <Registrations tenancy={tenancy} documents={documents} operation={operation} /> : null}
  </details>;
}

function Registrations({ tenancy, documents, operation }: Parameters<typeof ResidentialRegistrations>[0]) {
  const [beforeCycle, setBeforeCycle] = useState<number>();
  const load = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("managed_tenancy.rtb.registration.list", {
      tenancyId: tenancy.id, ...(beforeCycle === undefined ? {} : { beforeCycle }), limit: 24,
    }, { signal }));
    return { records: registerRecords(result["records"]).map(registerObject),
      next: typeof result["next"] === "number" ? result["next"] : undefined };
  }, [beforeCycle, operation, tenancy.id]);
  const resource = useRegisterResource(load);
  const mutation = useRegisterMutation(operation);
  return <section>
    <form onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      mutation.run("managed_tenancy.rtb.registration.track", () => ({
        tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision, cycle: Number(formText(values, "cycle")),
        verifiedDueOn: formText(values, "due"), declaration,
      }), () => { setBeforeCycle(undefined); resource.refresh(); }).catch(() => undefined);
    }}>
      <label>Years since commencement <input type="number" name="cycle" min="0" max="100" step="1" defaultValue="0" required /></label>
      <p>Use 0 for the initial registration and 1 for the first annual registration.</p>
      <label>Verified RTB due date <input type="date" name="due" required /></label>
      <label><input type="checkbox" required />{declaration}</label>
      <Status message={mutation.failure ?? ""} error={Boolean(mutation.failure)} />
      <button type="submit" className="secondary" disabled={mutation.busy}>Track registration cycle</button>
    </form>
    {resource.loading ? <Status message="Loading registration cycles…" /> : null}
    {resource.failure ? <Status message={resource.failure} error /> : null}
    {resource.data?.records.length ? <ul>
      {resource.data.records.map(record => <li key={String(record["id"])}>
        <strong>{record["cycle"] === 0 ? "Initial registration" : `Annual registration · year ${String(record["cycle"])}`}</strong>
        <p>Opens {registerText(record["cycleOpensOn"])} · Due {registerText(record["verifiedDueOn"])} · {humanise(registerText(record["status"]) ?? "")}</p>
        {record["filedOn"] ? <p>Filed {registerText(record["filedOn"])} · {registerText(record["registrationReference"])}</p> :
          <RegistrationReceipt operation={operation} record={record} documents={documents} refresh={resource.refresh} />}
      </li>)}
    </ul> : null}
    {beforeCycle !== undefined ? <button className="secondary" type="button" onClick={() => { setBeforeCycle(undefined); }}>Latest cycles</button> : null}
    {resource.data?.next !== undefined ? <button className="secondary" type="button" onClick={() => { setBeforeCycle(resource.data?.next); }}>Older cycles</button> : null}
  </section>;
}

function RegistrationReceipt({ record, documents, operation, refresh }: {
  readonly record: Row;
  readonly documents: readonly Row[];
  readonly operation: PropertyRegisterClient;
  readonly refresh: () => void;
}) {
  const mutation = useRegisterMutation(operation);
  const opensOn = registerText(record["cycleOpensOn"]) ?? undefined;
  return <details>
    <summary>Record RTB registration receipt</summary>
    {documents.length ? <form onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      mutation.run("managed_tenancy.rtb.registration.record_receipt", () => {
        const document = documents.find(item => item["id"] === formText(values, "proof"));
        if (!document) throw new Error("Choose the exact registration receipt.");
        return { id: record["id"], expectedRevision: record["revision"], filedOn: formText(values, "filed"),
          registrationReference: formText(values, "reference"),
          receipt: { receivedOn: formText(values, "received"), documentId: document["id"],
            documentVersion: document["revision"], documentDigest: document["digest"] } };
      }, refresh).catch(() => undefined);
    }}>
      <label>Filed date <input type="date" name="filed" min={opensOn} required /></label>
      <label>Confirmation received date <input type="date" name="received" min={opensOn} required /></label>
      <label>RTB registration reference <input name="reference" maxLength={100} required /></label>
      <label>Reviewed registration evidence <select name="proof" required>
        <option value="">Select a document</option>
        {documents.map(document => <option key={String(document["id"])} value={String(document["id"])}>{registerText(document["filename"])}</option>)}
      </select></label>
      <label><input type="checkbox" required />I verified that the evidence identifies this registration cycle and filing date.</label>
      <Status message={mutation.failure ?? ""} error={Boolean(mutation.failure)} />
      <button className="secondary" type="submit" disabled={mutation.busy}>Save registration receipt</button>
    </form> : <Status message="File the reviewed registration confirmation above." />}
  </details>;
}
