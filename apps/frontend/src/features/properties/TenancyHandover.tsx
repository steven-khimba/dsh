import { useCallback, useMemo, useState } from "react";
import type { PropertyClient, WorkRecord } from "../../adapters/property-client.js";
import { registerObject, registerRecord, registerRecords } from "../../adapters/property-register-client.js";
import { formText, Status, stringValue } from "./internal.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

export function TenancyHandover({ client, record }: {
  readonly client: PropertyClient;
  readonly record: WorkRecord;
}) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Start managed tenancy</summary>
    {open ? <HandoverForm client={client} record={record} /> : null}
  </details>;
}

function HandoverForm({ client, record }: {
  readonly client: PropertyClient;
  readonly record: WorkRecord;
}) {
  const instructionId = stringValue(record.data, "instructionId");
  const operation = useMemo(() => (name: string, input: Readonly<Record<string, unknown>>, options?: {
    readonly key?: string;
    readonly signal?: AbortSignal;
  }) => client.mutate(name, input, options?.key, options?.signal), [client]);
  const load = useCallback(async (signal: AbortSignal) => {
    if (!instructionId) return { existing: undefined, choices: [] };
    const tenancies = registerObject(await operation("managed_tenancy.list", { transactionId: record.id, limit: 1 }, { signal }));
    const first = registerRecords(tenancies["records"])[0];
    const existing = first ? registerRecord(first) : undefined;
    if (existing && existing.data["status"] !== "draft") return { existing, choices: [] };
    const result = registerObject(await operation("mandate.list", { instructionId, status: "executed", limit: 50 }, { signal }));
    return { existing, choices: registerRecords(result["records"]).map(registerRecord)
      .filter(item => item.data["appointmentType"] === "landlord") };
  }, [instructionId, operation, record.id]);
  const mandates = useRegisterResource(load);
  const handover = useRegisterMutation(operation);

  const existing = mandates.data?.existing;
  if (existing && existing.data["status"] !== "draft") return <p>A managed tenancy is on file. <a href="#properties/tenancies">Open Tenancies</a></p>;
  if (mandates.loading) return <Status message="Loading signed landlord mandates…" />;
  if (mandates.failure) return <div>
    <Status message={mandates.failure} error />
    <button className="secondary" type="button" onClick={mandates.refresh}>Retry</button>
  </div>;
  const choices = mandates.data?.choices;
  if (!choices?.length) return <Status message="Record an executed landlord mandate on this instruction first." />;
  const selectedMandate = stringValue(existing?.data ?? {}, "mandateId");
  return <form key={existing?.revision ?? 0} onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const mandate = choices.find(item => item.id === formText(form, "mandate"));
    if (!mandate) return;
    handover.run("managed_tenancy.draft", () => ({
      transactionId: record.id,
      expectedTransactionRevision: record.revision,
      mandateId: mandate.id,
      expectedMandateRevision: mandate.revision,
      collectionMode: formText(form, "mode"),
      ...(existing ? { expectedDraftRevision: existing.revision } : {}),
    }), mandates.refresh).catch(() => undefined);
  }}>
    {existing ? <p>A draft is on file. Update it from the current letting and mandate before activation. <a href="#properties/tenancies">Open Tenancies</a></p> : null}
    <fieldset disabled={handover.busy}>
    <label>Executed landlord mandate
      <select name="mandate" required defaultValue={choices.some(mandate => mandate.id === selectedMandate) ? selectedMandate : ""}>
        <option value="">Select a mandate</option>
        {choices.map(mandate => <option key={mandate.id} value={mandate.id}>
          {stringValue(mandate.data, "templateId")} · {stringValue(mandate.data, "executedAt").slice(0, 10)} · {mandate.id.slice(-8)}
        </option>)}
      </select>
    </label>
    <label>Rent collection arrangement
      <select name="mode" required defaultValue={stringValue(existing?.data ?? {}, "collectionMode")}>
        <option value="">Select an arrangement</option>
        <option value="agency_managed">Agency collects rent</option>
        <option value="landlord_direct">Landlord receives rent directly</option>
        <option value="record_only">Record only</option>
      </select>
    </label>
    <Status message={handover.failure ?? ""} error={Boolean(handover.failure)} />
    <button className="secondary" type="submit">{existing ? "Update tenancy draft" : "Create tenancy draft"}</button>
    </fieldset>
  </form>;
}
