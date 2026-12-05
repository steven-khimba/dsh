import { useCallback, useState } from "react";
import {
  registerObject, registerRecord, registerRecords, registerText, type PropertyRegisterClient, type RegisterRecord,
} from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { humanise } from "./model.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

const eur = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });
const declaration = "I reviewed the allocation basis, dates, caps and amounts against the approved leases and official books.";
const closingDeclaration = "I verified the balancing debits and credits against the frozen schedule and recorded on-account demands.";
const money = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) ? eur.format(value / 100) : "—";
const scheduleLabel = (phase: unknown) => phase === "budget" ? "budget" : "year-end schedule";

export function CommercialServiceCharges({ operation, userId }: {
  readonly operation: PropertyRegisterClient;
  readonly userId: string;
}) {
  const [open, setOpen] = useState(false);
  return <details className="property-register-section" onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Commercial service charges</summary>
    {open ? <Schemes operation={operation} userId={userId} /> : null}
  </details>;
}

function Schemes({ operation, userId }: { readonly operation: PropertyRegisterClient; readonly userId: string }) {
  const [selectedId, setSelectedId] = useState<string>();
  const [correctingId, setCorrectingId] = useState<string>();
  const [after, setAfter] = useState<string>();
  const getSchemes = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("managed_tenancy.commercial_charges.list", {
      ...(after ? { after } : {}), limit: 20,
    }, { signal }));
    return { schemes: registerRecords(result["records"]).map(registerObject), next: registerText(result["next"]) };
  }, [after, operation]);
  const getSelected = useCallback(async (signal: AbortSignal) => {
    if (!selectedId) return null;
    return registerObject(await operation("managed_tenancy.commercial_charges.get", { id: selectedId }, { signal }));
  }, [selectedId, operation]);
  const schemes = useRegisterResource(getSchemes);
  const selection = useRegisterResource(getSelected);
  const current = selection.data ? registerRecord(selection.data) : null;
  const draft = current?.data["status"] === "draft" ? current : null;
  const approved = current?.data["status"] === "approved" ? current : null;
  const correcting = approved && correctingId === approved.id ? approved : null;
  const approval = useRegisterMutation(operation);
  const eligibleReviewer = selection.data && selection.data["createdBy"] !== userId && selection.data["updatedBy"] !== userId;

  return <>
    {schemes.loading ? <Status message="Loading service-charge schedules…" /> : null}
    {schemes.failure ? <>
      <Status message={schemes.failure} error />
      <button type="button" className="secondary" onClick={schemes.refresh}>Retry schedules</button>
    </> : null}
    {schemes.data?.schemes.length ? <ul className="property-register-related">
      {schemes.data.schemes.map(scheme => {
        const id = registerText(scheme["id"]);
        if (!id) return null;
        return <li key={id}>
          <button type="button" className="secondary" onClick={() => { setSelectedId(id); }}>
            {registerText(scheme["accountingYearReference"])} · {scheme["correctionOf"] ? "Correction" : scheduleLabel(scheme["phase"])} · {humanise(registerText(scheme["status"]) ?? "")}
          </button>
        </li>;
      })}
    </ul> : schemes.data ? <Status message="No commercial schedules saved." /> : null}
    {after ? <button type="button" className="secondary" onClick={() => { setAfter(undefined); }}>First schedules</button> : null}
    {schemes.data?.next ? <button type="button" className="secondary" onClick={() => {
      setAfter(schemes.data?.next ?? undefined);
    }}>More schedules</button> : null}
    {selectedId && selection.loading ? <Status message="Loading selected schedule…" /> : null}
    {selection.failure ? <Status message={selection.failure} error /> : null}
    {selectedId ? <button type="button" className="secondary" onClick={() => { setSelectedId(undefined); }}>Start a new schedule</button> : null}
    {current ? <div>
      <h3>{approved ? "Approved" : "Draft"} {scheduleLabel(current.data["phase"])}</h3>
      {current.data["correction"] ? <p>Correction reason {registerText(registerObject(current.data["correction"])["reason"])}</p> : null}
      <ChargeSchedule data={current.data} />
      {draft && eligibleReviewer ? <form onSubmit={event => {
        event.preventDefault();
        approval.run("managed_tenancy.commercial_charges.approve", () => ({
          id: draft.id, expectedRevision: draft.revision, sourceDeclaration: declaration,
        }), () => {
          selection.refresh();
          schemes.refresh();
        }).catch(() => undefined);
      }}>
        <label><input type="checkbox" required />{declaration}</label>
        <Status message={approval.failure ?? ""} error={Boolean(approval.failure)} />
        <button type="submit" className="secondary" disabled={approval.busy}>Approve {scheduleLabel(draft.data["phase"])}</button>
      </form> : null}
      {draft && !eligibleReviewer ? <p>A different administrator reviews and approves this draft.</p> : null}
      {approved ? <ChargeDemands key={approved.id} schedule={approved} operation={operation}
        onCorrection={() => { setCorrectingId(approved.id); }} /> : null}
    </div> : null}
    {!selectedId || draft || correcting ? <SchemeImport key={draft ? `${draft.id}:${String(draft.revision)}` : correcting?.id ?? "new"}
      operation={operation} draft={draft} predecessor={correcting} onSaved={id => {
        setCorrectingId(undefined);
        setSelectedId(id);
        selection.refresh();
        schemes.refresh();
      }} /> : null}
  </>;
}

function SchemeImport({ operation, draft, predecessor, onSaved }: {
  readonly operation: PropertyRegisterClient;
  readonly draft: RegisterRecord | null;
  readonly predecessor: RegisterRecord | null;
  readonly onSaved: (id: string) => void;
}) {
  const preview = useRegisterMutation(operation);
  const save = useRegisterMutation(operation);
  const [review, setReview] = useState<ReturnType<typeof registerObject>>();
  const [phase, setPhase] = useState(draft?.data["phase"] === "budget" ? "budget" : "year_end");
  const [correctionReason, setCorrectionReason] = useState("");
  const source = draft ?? predecessor;
  function readBasis(text: string): ReturnType<typeof registerObject> {
    try { return registerObject(JSON.parse(text)); }
    catch { throw new Error("Enter a JSON object containing the approved allocation basis and accounting entries."); }
  }
  return <>
    <form onChange={() => { setReview(undefined); }} onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      setReview(undefined);
      preview.run("managed_tenancy.commercial_charges.preview", () => ({ phase, basis: readBasis(formText(fields, "basis")) }),
        result => { setReview(registerObject(result)); }).catch(() => undefined);
    }}>
      <fieldset className="property-register-fields" disabled={preview.busy || save.busy}>
        <legend>{draft ? "Revise draft basis" : predecessor ? "Prepare linked correction" : "Prepare service-charge schedule"}</legend>
        {!source ? <label>Schedule type
          <select value={phase} onChange={event => { setPhase(event.currentTarget.value); }}>
            <option value="year_end">Year-end allocation</option>
            <option value="budget">On-account budget</option>
          </select>
        </label> : null}
        {predecessor ? <label>Reason for correction
          <textarea value={correctionReason} onChange={event => { setCorrectionReason(event.currentTarget.value); }} rows={2}
            maxLength={500} required />
        </label> : null}
        <label>Approved scheme basis (JSON)
          <textarea name="basis" rows={8} maxLength={250_000} required spellCheck={false}
            defaultValue={source ? JSON.stringify(source.data["basis"], null, 2) : ""} />
        </label>
        <p>Use CRM building and unit IDs, reviewed liability dates and amounts in euro cents.</p>
        {phase === "budget" ? <p>Use the approved budget amount, an empty accounting entries list and zero on-account amounts.</p> : null}
        <details>
          <summary>Required import fields</summary>
          <p>Supply buildingId, accountingYearReference, start, endExclusive, allocationBasis, allocationApprovalReference,
            accountingApprovalReference, vatBasis, budgetCents, entries and units. Use contract_shares or reviewed_floor_area
            for allocationBasis and net or gross for vatBasis.</p>
          <p>For each accounting entry supply reference, kind, amountCents and recoverable. Entry kinds are invoice, accrual_added,
            accrual_reversed, prepayment_deferred, prepayment_released and supplier_credit.</p>
          <p>For each unit supply unitId, weight and bands. Supply liable, start and endExclusive for each band.
            A tenancy band takes tenancyId, tenancyRevision, leaseReference, capCents and onAccountDemandedCents.
            A landlord_void or landlord_retained band takes reason. Use null for an uncapped tenancy or an unavailable budget.</p>
        </details>
        <Status message={preview.failure ?? ""} error={Boolean(preview.failure)} />
        <button type="submit" className="secondary">Preview service-charge schedule</button>
      </fieldset>
    </form>
    {review ? <>
      <h3>Allocation preview</h3>
      <ChargeSchedule data={review} />
      <p>Save the preview for independent review. This workflow records an internal schedule.</p>
      <Status message={save.failure ?? ""} error={Boolean(save.failure)} />
      <button type="button" className="secondary" disabled={save.busy} onClick={() => {
        save.run("managed_tenancy.commercial_charges.save", () => ({
          phase, basis: review["basis"],
          ...(draft ? { draft: { id: draft.id, expectedRevision: draft.revision } } : {}),
          ...(draft?.data["correction"] ? { correction: draft.data["correction"] } : {}),
          ...(predecessor ? { correction: { schemeId: predecessor.id, schemeRevision: predecessor.revision, reason: correctionReason.trim() } } : {}),
        }), result => { onSaved(registerRecord(result).id); }).catch(() => undefined);
      }}>Save service-charge draft</button>
    </> : null}
  </>;
}

function amountCents(amount: string) {
  const [whole, fraction = ""] = amount.split(".");
  if (!/^\d{1,12}(?:\.\d{1,2})?$/u.test(amount)) throw new Error("Enter an amount in euro with up to two decimal places.");
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (cents <= 0) throw new Error("Enter a demand amount greater than zero.");
  return cents;
}

function downloadDemand(demand: ReturnType<typeof registerObject>, line: ReturnType<typeof registerObject>) {
  const reference = registerText(demand["accountingReference"]) ?? "demand";
  const kind = demand["predecessorDemandId"] ? "Service-charge correction" :
    demand["type"] === "on_account" ? "On-account service-charge demand" : "Year-end service-charge demand";
  const amount = line["amountCents"];
  const body = [
    kind,
    `Accounting reference: ${reference}`,
    `Demand date: ${registerText(demand["effectiveOn"]) ?? ""}`,
    `Accounting year: ${registerText(demand["accountingYearReference"]) ?? ""}`,
    `Lease: ${registerText(line["leaseReference"]) ?? ""}`,
    `Liability: ${registerText(line["start"]) ?? ""} to before ${registerText(line["endExclusive"]) ?? ""}`,
    `Allocated share: ${money(line["allocationCents"])}`,
    `On account: ${money(line["onAccountCents"])}`,
    ...(demand["predecessorDemandId"] ? [`Previous balance: ${money(line["priorBalancingCents"])}`] : []),
    `${typeof amount === "number" && amount < 0 ? "Credit" : "Debit"}: ${typeof amount === "number" ? money(Math.abs(amount)) : "—"}`,
  ].join("\n");
  const href = URL.createObjectURL(new Blob([body], { type: "text/plain;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = `${reference.replace(/[^\p{L}\p{N}._-]/gu, "-")}.txt`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => { URL.revokeObjectURL(href); }, 1000);
}

function ChargeDemands({ operation, schedule, onCorrection }: {
  readonly operation: PropertyRegisterClient;
  readonly schedule: RegisterRecord;
  readonly onCorrection: () => void;
}) {
  const [after, setAfter] = useState<string>();
  const [saved, setSaved] = useState(false);
  const mutation = useRegisterMutation(operation);
  const read = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("managed_tenancy.commercial_charges.demands.list", {
      id: schedule.id, ...(after ? { after } : {}), limit: 20,
    }, { signal }));
    return { rows: registerRecords(result["records"]).map(registerObject), next: registerText(result["next"]) };
  }, [after, operation, schedule.id]);
  const demands = useRegisterResource(read);
  const budget = schedule.data["phase"] === "budget";
  const balances = registerObject(schedule.data["calculation"]);
  const tenants = registerRecords(balances["allocations"]).map(registerObject).flatMap(unit =>
    registerRecords(unit["bands"]).map(registerObject).flatMap(band => {
      const basis = registerObject(band["basis"]);
      if (basis["liable"] !== "tenancy") return [];
      return [{ unitId: registerText(unit["unitId"]), tenancyId: registerText(basis["tenancyId"]),
        leaseReference: registerText(basis["leaseReference"]), allocation: money(band["allocatedCents"]) }];
    }));
  const closed = !budget && Boolean(demands.data?.rows.length);
  return <>
    <h4>Recorded demands</h4>
    <p>These entries link official accounting references to this exact schedule version.</p>
    {demands.loading ? <Status message="Loading recorded demands…" /> : null}
    {demands.failure ? <>
      <Status message={demands.failure} error />
      <button type="button" className="secondary" onClick={demands.refresh}>Retry demands</button>
    </> : null}
    {demands.data?.rows.map(demand => <details key={registerText(demand["id"])}>
      <summary>{registerText(demand["accountingReference"])} · {registerText(demand["effectiveOn"])}</summary>
      <p>Schedule revision {String(demand["schemeRevision"])} · {demand["predecessorDemandId"] ? "Correction" : budget ? "On account" : "Year end"}</p>
      <p>Accounting period {registerText(demand["periodStart"])} to before {registerText(demand["periodEndExclusive"])}</p>
      {demand["predecessorDemandId"] ? <p>Preceding demand ID {registerText(demand["predecessorDemandId"])}</p> : null}
      {registerRecords(demand["lines"]).length ? <ul>
        {registerRecords(demand["lines"]).map(registerObject).map(line => <li key={registerText(line["tenancyId"])}>
          {registerText(line["leaseReference"])} · unit {registerText(line["unitId"])} · {money(line["amountCents"])}
          {typeof line["amountCents"] === "number" && line["amountCents"] < 0 ? " credit" : " debit"}
          {" "}<button type="button" className="secondary" onClick={() => { downloadDemand(demand, line); }}>
            Download demand for {registerText(line["leaseReference"])}
          </button>
        </li>)}
      </ul> : <p>No balancing debit or credit was due.</p>}
    </details>)}
    {demands.data?.rows.length === 0 ? <Status message="No demands recorded for this schedule." /> : null}
    {after ? <button type="button" className="secondary" onClick={() => { setAfter(undefined); }}>First demands</button> : null}
    {demands.data?.next ? <button type="button" className="secondary" onClick={() => {
      setAfter(demands.data?.next ?? undefined);
    }}>More demands</button> : null}
    {closed ? <button type="button" className="secondary" onClick={onCorrection}>Prepare linked correction</button> : null}
    {demands.data && !closed && (!budget || tenants.length > 0) ? <form onSubmit={event => {
      event.preventDefault();
      const form = event.currentTarget;
      const input = new FormData(form);
      setSaved(false);
      mutation.run(budget ? "managed_tenancy.commercial_charges.demands.on_account" : "managed_tenancy.commercial_charges.demands.close", () => {
        const common = { id: schedule.id, expectedRevision: schedule.revision,
          accountingReference: formText(input, "accountingReference"), effectiveOn: formText(input, "effectiveOn") };
        if (!budget) return { ...common, declaration: closingDeclaration };
        const tenancy = tenants[Number(formText(input, "tenancy"))];
        if (!tenancy) throw new Error("Choose a tenancy from the approved budget.");
        return { ...common, unitId: tenancy.unitId, tenancyId: tenancy.tenancyId, amountCents: amountCents(formText(input, "amount")) };
      }, () => {
        form.reset();
        setSaved(true);
        if (after) setAfter(undefined);
        else demands.refresh();
      }).catch(() => undefined);
    }}>
      <fieldset className="property-register-fields" disabled={mutation.busy}>
        <legend>{budget ? "Record on-account demand" : schedule.data["correction"] ? "Record correcting debits and credits" : "Record balancing demand"}</legend>
        {budget ? <>
          <label>Tenancy
            <select name="tenancy" defaultValue="" required>
              <option value="" disabled>Choose a tenancy</option>
              {tenants.map((tenancy, index) => <option key={tenancy.tenancyId} value={index}>
                {tenancy.leaseReference} · {tenancy.allocation} allocation
              </option>)}
            </select>
          </label>
          <label>Amount (€) <input name="amount" inputMode="decimal" maxLength={15} required /></label>
        </> : null}
        <label>Accounting reference <input name="accountingReference" maxLength={160} required /></label>
        <label>Demand date <input name="effectiveOn" type="date" required /></label>
        {!budget ? <label><input type="checkbox" required />{closingDeclaration}</label> : null}
        <button type="submit" className="secondary">Record demand</button>
      </fieldset>
    </form> : null}
    <Status message={mutation.failure ?? (saved ? "Demand recorded." : "")} error={Boolean(mutation.failure)} />
  </>;
}

function ChargeSchedule({ data }: { readonly data: ReturnType<typeof registerObject> }) {
  const basis = registerObject(data["basis"]);
  const total = registerObject(data["calculation"]);
  const entries = registerRecords(basis["entries"]).map(registerObject);
  const units = registerRecords(total["allocations"]).map(registerObject);
  return <>
    <dl className="property-register-summary">
      {[
        ["Period", `${registerText(basis["start"]) ?? ""} to before ${registerText(basis["endExclusive"]) ?? ""}`],
        ["Basis reference", registerText(basis["allocationApprovalReference"])],
        ["Accounts reference", registerText(basis["accountingApprovalReference"])],
        ["Allocation basis", humanise(registerText(basis["allocationBasis"]) ?? "")],
        ["VAT basis", humanise(registerText(basis["vatBasis"]) ?? "")],
        ["Reviewed budget", money(basis["budgetCents"])],
        ["Approved recoverable total", money(total["recoverableCents"])],
        ["Occupiers", money(total["tenantCents"])],
        ["Landlord voids", money(total["landlordVoidCents"])],
        ["Landlord retained share", money(total["landlordRetainedCents"])],
        ["Landlord cap contribution", money(total["landlordCapCents"])],
        ["Occupier balancing amount", money(total["tenantBalancingCents"])],
      ].map(([label, amount]) => <div key={label}><dt>{label}</dt><dd>{amount}</dd></div>)}
    </dl>
    <details>
      <summary>Accounting entries</summary>
      <ul>{entries.map(entry => <li key={registerText(entry["reference"])}>
        {registerText(entry["reference"])} · {humanise(registerText(entry["kind"]) ?? "")} · {money(entry["amountCents"])}
        {entry["recoverable"] ? "" : " · Excluded"}
      </li>)}</ul>
    </details>
    <details>
      <summary>Unit and liability breakdown</summary>
      <p>Divide expenditure by approved unit weights, then by liability days. Allocate remaining cents by largest remainder,
        breaking ties by unit ID and liability start date. The landlord absorbs cap differences.</p>
      {units.map(unit => <section key={registerText(unit["unitId"])}>
        <h4>Unit {registerText(unit["unitId"])}</h4>
        <p>Share {String(unit["unitWeight"])} · {money(unit["unitAllocatedCents"])}</p>
        <ul>{registerRecords(unit["bands"]).map(registerObject).map(band => {
          const trace = registerObject(band["basis"]);
          return <li key={registerText(trace["start"])}>
            <strong>{registerText(trace["leaseReference"]) ?? humanise(registerText(trace["liable"]) ?? "")}</strong>
            <span> · {registerText(trace["start"])} to before {registerText(trace["endExclusive"])}
              {" · "}{String(band["days"])} days</span>
            <dl>
              <dt>Share before cap</dt><dd>{money(band["uncappedCents"])}</dd>
              <dt>Allocated</dt><dd>{money(band["allocatedCents"])}</dd>
              {trace["liable"] === "tenancy" ? <>
                <dt>Cap</dt><dd>{money(trace["capCents"])}</dd>
                <dt>Already demanded on account</dt><dd>{money(trace["onAccountDemandedCents"])}</dd>
                <dt>Balancing debit or credit</dt><dd>{money(band["balancingCents"])}</dd>
              </> : <><dt>Landlord share reason</dt><dd>{registerText(trace["reason"])}</dd></>}
            </dl>
          </li>;
        })}</ul>
      </section>)}
    </details>
  </>;
}
