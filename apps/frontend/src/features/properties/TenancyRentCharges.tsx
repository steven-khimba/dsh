import { useCallback, useState } from "react";
import { registerObject, registerRecord, registerRecords, registerText, type PropertyRegisterClient } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

const declaration = "I reviewed the rent periods, opening proration, due dates and coverage against the signed tenancy terms.";
const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });

export function TenancyRentCharges(props: {
  readonly tenancy: ReturnType<typeof registerRecord>;
  readonly administrator: boolean;
  readonly operation: PropertyRegisterClient;
}) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Rent charges</summary>
    {open ? <Charges {...props} /> : null}
  </details>;
}

function openingCents(value: string) {
  if (!value) return null;
  if (!/^\d{1,12}(?:\.\d{1,2})?$/u.test(value)) throw new Error("Enter the opening rent in euros and cents.");
  const [euros = "", cents = ""] = value.split(".");
  return Number(euros) * 100 + Number(cents.padEnd(2, "0"));
}

function Charges({ tenancy, administrator, operation }: {
  readonly tenancy: ReturnType<typeof registerRecord>;
  readonly administrator: boolean;
  readonly operation: PropertyRegisterClient;
}) {
  const [after, setAfter] = useState<number>();
  const load = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("managed_tenancy.rent_charges.list", {
      tenancyId: tenancy.id, ...(after !== undefined ? { after } : {}), limit: 30,
    }, { signal }));
    return { records: registerRecords(result["records"]).map(registerRecord), next: result["next"] };
  }, [after, operation, tenancy.id]);
  const charges = useRegisterResource(load);
  const generate = useRegisterMutation(operation);
  const preview = useRegisterMutation(operation);
  const [basis, setBasis] = useState<{
    readonly input: Readonly<Record<string, unknown>>;
    readonly periods: readonly Readonly<Record<string, unknown>>[];
    readonly reviewedLeaseChanges: readonly Readonly<Record<string, unknown>>[];
  }>();
  const saved = after === undefined ? charges.data?.records[0]?.data : undefined;
  const savedProration = saved?.["openingProrationCents"];
  const recordedFullPeriods = charges.data?.records.filter(record => record.data["periodKind"] === "full_period").length ?? 0;
  return <>
    {charges.loading ? <Status message="Loading rent charges…" /> : null}
    {charges.failure ? <div>
      <Status message={charges.failure} error />
      <button type="button" className="secondary" onClick={charges.refresh}>Retry</button>
    </div> : null}
    {charges.data?.records.length ? <table>
      <thead><tr><th scope="col">Period begins</th><th scope="col">Next period begins</th><th scope="col">Due</th><th scope="col">Charge</th></tr></thead>
      <tbody>{charges.data.records.map(record => <tr key={record.id}>
        <td>{registerText(record.data["periodStart"])}</td>
        <td>{registerText(record.data["periodEndExclusive"])}</td>
        <td>{registerText(record.data["dueDate"])}</td>
        <td>{typeof record.data["amountCents"] === "number" ? euro.format(record.data["amountCents"] / 100) : "Unavailable"}</td>
      </tr>)}</tbody>
    </table> : charges.data ? <Status message="No rent charges are recorded." /> : null}
    {after !== undefined ? <button type="button" className="secondary" onClick={() => { setAfter(undefined); }}>First page</button> : null}
    {typeof charges.data?.next === "number" ? <button type="button" className="secondary" onClick={() => {
      const cursor = charges.data?.next;
      if (typeof cursor === "number") setAfter(cursor);
    }}>Next charges</button> : null}
    {administrator && charges.data && after === undefined && tenancy.data["collectionMode"] === "agency_managed" ? <form onChange={() => { setBasis(undefined); }} onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      let requested: Readonly<Record<string, unknown>> = {};
      setBasis(undefined);
      preview.run("managed_tenancy.rent_charges.preview", () => {
        requested = {
        tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision,
        firstFullPeriodStart: formText(form, "first"),
        openingProrationCents: openingCents(formText(form, "proration")),
        fullPeriodCount: Number(formText(form, "count")),
        dueTiming: formText(form, "timing"),
        contractEndExclusive: formText(form, "end") || null,
        };
        return requested;
      }, result => {
        const proposed = registerObject(result);
        setBasis({ input: requested, periods: registerRecords(proposed["periods"]).map(registerObject),
          reviewedLeaseChanges: registerRecords(proposed["reviewedLeaseChanges"] ?? []).map(registerObject) });
      }).catch(() => undefined);
    }}>
      <fieldset disabled={preview.busy || generate.busy}>
        <label>First full rent period <input type="date" name="first" required
          defaultValue={registerText(saved?.["firstFullPeriodStart"]) ?? registerText(tenancy.data["commencementDate"]) ?? ""} /></label>
        <label>Opening part-period amount (€) <input name="proration" inputMode="decimal"
          defaultValue={typeof savedProration === "number" ? (savedProration / 100).toFixed(2) : ""} /></label>
        <p>Leave the opening amount blank if there is no part-period. Enter 0 if the signed terms waive it.</p>
        <label>Total full periods to generate <input type="number" name="count" min="1" max="120" defaultValue={Math.max(3, recordedFullPeriods)} required /></label>
        <label>Rent due at <select name="timing" required defaultValue={registerText(saved?.["dueTiming"]) ?? ""}>
          <option value="">Select due timing</option><option value="period_start">Start of the period</option><option value="period_end">End of the period</option>
        </select></label>
        <label>First date outside the original signed term <input type="date" name="end" defaultValue={registerText(saved?.["contractEndExclusive"]) ?? ""} /></label>
        <Status message={preview.failure ?? ""} error={Boolean(preview.failure)} />
        <button type="submit" className="secondary">Review charge dates and amounts</button>
      </fieldset>
    </form> : null}
    {basis && administrator ? <form onSubmit={event => {
      event.preventDefault();
      generate.run("managed_tenancy.rent_charges.generate", () => ({ ...basis.input, reviewDeclaration: declaration,
        ...(basis.reviewedLeaseChanges.length ? { reviewedLeaseChanges: basis.reviewedLeaseChanges } : {}) }),
        () => { setBasis(undefined); setAfter(undefined); charges.refresh(); }).catch(() => undefined);
    }}>
      <h3>Proposed rent periods</h3>
      <ul>{basis.periods.map(period => {
        const effectiveOn = period["leaseChange"] ? registerText(registerObject(period["leaseChange"])["effectiveOn"]) : null;
        return <li key={String(period["periodStart"])}>
          {registerText(period["periodStart"])} · due {registerText(period["dueDate"])} ·
          {" "}{typeof period["amountCents"] === "number" ? euro.format(period["amountCents"] / 100) : "Unavailable"}
          {effectiveOn ? ` · Signed change effective ${effectiveOn}` : ""}
          {period["existingChargeId"] ? " · Already recorded" : ""}
        </li>;
      })}</ul>
      <label><input type="checkbox" required />{declaration}</label>
      <Status message={generate.failure ?? ""} error={Boolean(generate.failure)} />
      <button type="submit" className="secondary" disabled={generate.busy}>Generate rent charges</button>
    </form> : null}
  </>;
}
