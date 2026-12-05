import { useCallback, useState } from "react";
import {
  encodeSignedReport, registerObject, registerRecord, registerRecords, registerText,
  type PropertyRegisterClient, type RegisterRecord,
} from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { humanise } from "./model.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

type Props = { readonly tenancy: RegisterRecord; readonly operation: PropertyRegisterClient };
type Purpose = "inventory" | "renewal" | "checkout";
type Row = ReturnType<typeof registerObject>;
const prefix = "managed_tenancy.handover.";
const evidenceSources = {
  inventory: "tenancy_check_in_inventory", renewal: "tenancy_renewal_evidence", checkout: "tenancy_checkout_evidence",
} as const;
const labels = { inventory: "Check-in inventory", renewal: "Renewal evidence", checkout: "Check-out evidence" } as const;
const declaration = "I verified this inventory and its evidence against the property at check-in.";

export function TenancyHandoverRecords(props: Props) {
  const [open, setOpen] = useState(false);
  return <details className="property-register-section" onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Check-in and tenancy follow-up</summary>
    {open ? <Handover {...props} /> : null}
  </details>;
}

function Handover({ tenancy, operation }: Props) {
  const scope = { tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision };
  const load = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation(prefix + "list", {
      tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision,
    }, { signal }));
    return {
      lettingId: registerText(result["lettingId"]), ended: result["occupationEnded"] === true,
      today: registerText(result["today"]) ?? "", managementReason: registerText(result["managementReason"]),
      entries: registerRecords(result["entries"]).map(registerRecord),
      evidence: registerRecords(result["evidence"]).map(registerObject),
    };
  }, [operation, tenancy.id, tenancy.revision]);
  const resource = useRegisterResource(load);
  const save = useRegisterMutation(operation);
  const upload = useRegisterMutation(operation);
  const [purpose, setPurpose] = useState<Purpose>("inventory");
  const [rows, setRows] = useState([0]);
  const data = resource.data;
  const inventory = data?.entries.find(row => row.data["type"] === "inventory");
  const reminders = data?.entries.filter(row => row.data["type"] === "reminder") ?? [];

  function evidence(fields: FormData, documents: readonly Row[]) {
    const file = documents.find(document => document["id"] === formText(fields, "documentId"));
    if (!file) throw new Error("Select the reviewed evidence PDF.");
    return { documentId: file["id"], documentVersion: file["revision"], documentDigest: file["digest"],
      receivedOn: formText(fields, "receivedOn") };
  }

  return <>
    {resource.loading ? <Status message="Loading tenancy handover…" /> : null}
    {resource.failure ? <>
      <Status message={resource.failure} error />
      <button type="button" className="secondary" onClick={resource.refresh}>Retry tenancy handover</button>
    </> : null}
    {data?.lettingId ? <>
      {data.managementReason ? <Status message={data.managementReason} /> : null}
      <details>
        <summary>File reviewed handover evidence</summary>
        <form onSubmit={event => {
          event.preventDefault();
          const element = event.currentTarget;
          const file = new FormData(element).get("evidence");
          upload.run("document.create", async () => {
            if (!(file instanceof File) || file.size > 5_000_000) throw new Error("Choose a reviewed PDF up to 5 MB.");
            return { ownerKind: "letting_transaction", ownerId: data.lettingId, classification: "correspondence",
              source: evidenceSources[purpose], verificationStatus: "reviewed", accessLevel: "restricted",
              filename: file.name, contentType: "application/pdf", contentBase64: await encodeSignedReport(file) };
          }, () => { element.reset(); resource.refresh(); }).catch(() => undefined);
        }}>
          <fieldset className="property-register-fields" disabled={upload.busy}>
            <legend>Restricted letting document</legend>
            <label>Evidence purpose <select value={purpose}
              onChange={event => { setPurpose(event.target.value as Purpose); }}>
              {Object.entries(labels).map(([value, title]) => <option key={value} value={value}>{title}</option>)}
            </select></label>
            <label>Reviewed handover PDF <input type="file" name="evidence" accept=".pdf,application/pdf" required /></label>
            <label><input type="checkbox" required />I checked that this evidence belongs to this letting.</label>
            <Status message={upload.failure ?? ""} error={Boolean(upload.failure)} />
            <button type="submit" className="secondary">File handover evidence</button>
          </fieldset>
        </form>
      </details>
      {inventory ? <details>
        <summary>Recorded check-in inventory</summary>
        <p>Inspected on {registerText(inventory.data["inspectedOn"])}</p>
        <ul>{registerRecords(inventory.data["items"]).map(registerObject).map((item, index) => <li key={index}>
          <strong>{registerText(item["area"])} · {registerText(item["item"])}</strong>{" · "}
          {String(item["quantity"])} · {humanise(registerText(item["condition"]) ?? "")}
          {item["note"] ? <p>{registerText(item["note"])}</p> : null}
        </li>)}</ul>
      </details> : null}
      {!inventory && !data.ended && !data.managementReason ? <details>
        <summary>Record check-in inventory</summary>
        <form onSubmit={event => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          save.run(prefix + "inventory.record", () => ({
            ...scope, inspectedOn: formText(fields, "inspectedOn"), declaration,
            evidence: evidence(fields, data.evidence),
            items: rows.map(row => ({
              area: formText(fields, `area-${String(row)}`), item: formText(fields, `item-${String(row)}`),
              quantity: Number(formText(fields, `quantity-${String(row)}`)),
              condition: formText(fields, `condition-${String(row)}`), note: formText(fields, `note-${String(row)}`) || null,
            })),
          }), resource.refresh).catch(() => undefined);
        }}>
          <fieldset className="property-register-fields" disabled={save.busy}>
            <legend>Reviewed inventory</legend>
            <label>Check-in inspection date <input type="date" name="inspectedOn" required /></label>
            {rows.map((row, index) => <fieldset key={row}>
              <legend>Item {index + 1}</legend>
              <label>Area <input name={`area-${String(row)}`} maxLength={100} required /></label>
              <label>Item <input name={`item-${String(row)}`} maxLength={140} required /></label>
              <label>Quantity <input type="number" name={`quantity-${String(row)}`} min={1} max={1000} defaultValue={1} required /></label>
              <label>Condition <select name={`condition-${String(row)}`} defaultValue="" required>
                <option value="">Select condition</option>
                {["good", "worn", "damaged", "missing", "unchecked"].map(condition =>
                  <option key={condition} value={condition}>{humanise(condition)}</option>)}
              </select></label>
              <label>Condition note <input name={`note-${String(row)}`} maxLength={500} /></label>
              {rows.length > 1 ? <button className="secondary" type="button" onClick={() => {
                setRows(previous => previous.filter(item => item !== row));
              }}>Remove item {index + 1}</button> : null}
            </fieldset>)}
            <button type="button" className="secondary" disabled={rows.length >= 100}
              onClick={() => { setRows(previous => [...previous, Math.max(...previous) + 1]); }}>Add inventory item</button>
            <EvidenceFields purpose="inventory" documents={data.evidence} />
            <label><input type="checkbox" required />{declaration}</label>
            <button type="submit" className="secondary">Save inventory</button>
          </fieldset>
        </form>
      </details> : null}
      <h3>Evidence reminders</h3>
      {reminders.length ? <ul>
        {reminders.map(record => {
          const reminder = record.data["purpose"] === "checkout" ? "checkout" : "renewal";
          const resolution = record.data["resolution"] ? registerObject(record.data["resolution"]) : null;
          const result = resolution ? registerObject(resolution["result"]) : null;
          const date = registerText(record.data["dueOn"]) ?? "";
          const status = result ? (result["action"] === "cancel" ? "Cancelled" : "Evidence recorded")
            : reminder === "renewal" && data.ended ? "Occupation ended"
              : date < data.today ? "Overdue" : date === data.today ? "Due today" : "Upcoming";
          return <li key={record.id}><details>
            <summary>{labels[reminder]} · {status}</summary>
            <p>{date} · {registerText(record.data["reference"])}</p>
            {result ? <p>{registerText(result["note"])}</p> : <form onSubmit={event => {
              event.preventDefault();
              const fields = new FormData(event.currentTarget);
              const action = event.nativeEvent.submitter?.getAttribute("value");
              save.run(prefix + "reminder.resolve", () => ({
                id: record.id, expectedRevision: record.revision,
                resolution: { action: action === "cancel" ? "cancel" : "attach_evidence",
                  note: formText(fields, "note"), ...(action === "cancel" ? {} : { evidence: evidence(fields, data.evidence) }) },
              }), resource.refresh).catch(() => undefined);
            }}>
              <fieldset disabled={save.busy}>
                <legend>Resolve reminder</legend>
                <EvidenceFields purpose={reminder} documents={data.evidence} />
                <label>Outcome or cancellation note <textarea name="note" maxLength={600} required /></label>
                <button type="submit" value="attach_evidence" className="secondary">Attach reminder evidence</button>
                <button type="submit" value="cancel" className="secondary" formNoValidate>Cancel this reminder</button>
              </fieldset>
            </form>}
          </details></li>;
        })}
      </ul> : <Status message="No tenancy evidence reminders." />}
      {!data.managementReason ? <form onSubmit={event => {
        event.preventDefault();
        const element = event.currentTarget;
        const fields = new FormData(element);
        save.run(prefix + "reminder.record", () => ({ ...scope, purpose: formText(fields, "purpose"),
          dueOn: formText(fields, "dueOn"), reference: formText(fields, "reference"),
        }), () => { element.reset(); resource.refresh(); }).catch(() => undefined);
      }}>
        <fieldset className="property-register-fields" disabled={save.busy}>
          <legend>Schedule evidence reminder</legend>
          <label>Follow-up type <select name="purpose">
            {!data.ended ? <option value="renewal">Renewal evidence</option> : null}
            <option value="checkout">Check-out evidence</option>
          </select></label>
          <label>Follow-up date <input type="date" name="dueOn" required /></label>
          <label>Lease or diary reference <input name="reference" maxLength={200} required /></label>
          <button type="submit" className="secondary">Save evidence reminder</button>
        </fieldset>
      </form> : null}
      <Status message={save.failure ?? ""} error={Boolean(save.failure)} />
    </> : null}
  </>;
}

function EvidenceFields({ purpose, documents }: { readonly purpose: Purpose; readonly documents: readonly Row[] }) {
  return <>
    <label>Reviewed evidence PDF <select name="documentId" required defaultValue="">
      <option value="">Select reviewed evidence</option>
      {documents.filter(document => document["source"] === evidenceSources[purpose]).map(document =>
        <option key={registerText(document["id"])} value={registerText(document["id"]) ?? ""}>
          {registerText(document["filename"])}
        </option>)}
    </select></label>
    <label>Evidence receipt date <input type="date" name="receivedOn" required /></label>
  </>;
}
