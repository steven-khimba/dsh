import { useCallback, useState } from "react";
import { registerObject, registerRecords, registerText, type PropertyRegisterClient, type RegisterRecord } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { humanise } from "./model.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

type Row = ReturnType<typeof registerObject>;
type Props = { readonly tenancy: RegisterRecord; readonly documents: readonly Row[]; readonly operation: PropertyRegisterClient };
const declaration = "I verified the applicable rent review interval, prior rent, calculator result and comparable tenancies.";
const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });

function cents(input: string): number {
  const parsed = /^(\d{1,12})(?:\.(\d{1,2}))?$/u.exec(input);
  if (!parsed) throw new RangeError("Enter amounts in euros and cents.");
  return Number(parsed[1]) * 100 + Number((parsed[2] ?? "").padEnd(2, "0"));
}

export function ResidentialRentReviews(props: Props) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Prepare a rent review</summary>
    {open ? <ReviewForm {...props} /> : null}
  </details>;
}

function ReviewForm({ tenancy, documents, operation }: Props) {
  const [manual, setManual] = useState(true);
  const [draft, setDraft] = useState<{ basis: Row; result: Row }>();
  const [saved, setSaved] = useState(false);
  const [cursor, setCursor] = useState<Row>();
  const load = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("managed_tenancy.rtb.rent_review.list", {
      tenancyId: tenancy.id, ...(cursor ? { cursor } : {}),
    }, { signal }));
    return { rows: registerRecords(result["records"]).map(registerObject),
      next: result["next"] ? registerObject(result["next"]) : undefined };
  }, [operation, tenancy.id, cursor]);
  const drafts = useRegisterResource(load);
  const preview = useRegisterMutation(operation);
  const save = useRegisterMutation(operation);
  return <section>
    <p>Prepare the draft with the relevant evidence. Use the RTB calculator and rent register to verify the proposed rent.</p>
    <form onChange={() => { setDraft(undefined); setSaved(false); }} onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      let basis: Row = {};
      preview.run("managed_tenancy.rtb.rent_review.preview", () => {
        const proof = (prefix: string) => {
          const document = documents.find(entry => entry["id"] === formText(values, `${prefix}-document`));
          if (!document) throw new Error("Choose all three reviewed evidence documents.");
          return { receivedOn: formText(values, `${prefix}-date`), documentId: document["id"],
            documentVersion: document["revision"], documentDigest: document["digest"] };
        };
        const assessment = manual ? { route: "manual_review", reason: formText(values, "reason") } : {
          route: "reviewed_rtb_calculator", minimumMonths: Number(formText(values, "interval")),
          calculatorMaximumCents: cents(formText(values, "maximum")),
          comparables: ["first", "second", "third"].map(key => ({
            registrationReference: formText(values, `${key}-registration`), rentCents: cents(formText(values, `${key}-rent`)),
          })),
          rentHistoryEvidence: proof("history"), calculatorEvidence: proof("calculator"), comparablesEvidence: proof("market"), declaration,
        };
        const currentRent = formText(values, "current");
        basis = {
          tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision, lastRentSetOn: formText(values, "last") || null,
          currentRentCents: currentRent ? cents(currentRent) : null, proposedRentCents: cents(formText(values, "proposed")),
          plannedServiceOn: formText(values, "service"), proposedEffectiveOn: formText(values, "effective"), assessment,
        };
        return basis;
      }, result => { setDraft({ basis, result: registerObject(result) }); setSaved(false); }).catch(() => undefined);
    }}>
      <fieldset disabled={preview.busy || save.busy}>
        <legend>Proposed rent</legend>
        <label>Date rent was last set or reviewed <input name="last" type="date" required={!manual} /></label>
        <label>Current rent per period (€) <input name="current" inputMode="decimal" required={!manual} /></label>
        <label>Proposed rent per period (€) <input name="proposed" inputMode="decimal" required /></label>
        <label>Planned date of service <input name="service" type="date" required /></label>
        <label>Proposed effective date <input name="effective" type="date" required /></label>
        <label>Review route <select value={manual ? "manual" : "calculator"} onChange={event => { setManual(event.target.value === "manual"); }}>
          <option value="manual">Refer for manual review</option>
          <option value="calculator">Verified RTB calculator result</option>
        </select></label>
        {manual ? <><p>Leave the prior rent and its date blank if you have yet to verify them.</p>
          <label>Reason for manual review <select name="reason" required>
          <option value="">Select a reason</option>
          <option value="exemption_claim">Exemption claim</option><option value="market_reset">Market-rent reset</option>
          <option value="uncertain_history">Uncertain rent history</option><option value="special_tenancy">Special tenancy rules</option><option value="other">Other</option>
        </select></label></> : <>
          <label>Verified review interval <select name="interval" required>
            <option value="">Select the interval</option><option value="12">12 months</option><option value="24">24 months</option>
          </select></label>
          <label>Maximum from RTB calculator (€) <input name="maximum" inputMode="decimal" required /></label>
          {["first", "second", "third"].map(key => <fieldset key={key}>
            <legend>{humanise(key)} comparable tenancy</legend>
            <label>RTB registration reference <input name={`${key}-registration`} maxLength={100} required /></label>
            <label>Comparable rent per period (€) <input name={`${key}-rent`} inputMode="decimal" required /></label>
          </fieldset>)}
          <RentReviewEvidence label="Prior rent" prefix="history" documents={documents} />
          <RentReviewEvidence label="RTB calculator result" prefix="calculator" documents={documents} />
          <RentReviewEvidence label="Comparable tenancy records" prefix="market" documents={documents} />
          <label><input type="checkbox" required />{declaration}</label>
        </>}
        <Status message={preview.failure ?? ""} error={Boolean(preview.failure)} />
        <button type="submit" className="secondary">Review draft</button>
      </fieldset>
    </form>
    {draft ? <section>
      <h3>{draft.result["status"] === "draft_evidence_checked" ? "Evidence checks complete" : "Draft requires manual review"}</h3>
      <p>{registerText(draft.result["warning"])}</p>
      {registerText(draft.result["minimumEffectiveOn"]) ? <p>Earliest effective date {registerText(draft.result["minimumEffectiveOn"])}</p> : null}
      {saved ? <Status message="Rent review draft saved." /> : <button type="button" className="secondary" disabled={save.busy || preview.busy} onClick={() => {
        save.run("managed_tenancy.rtb.rent_review.record", () => ({ basis: draft.basis, expectedPreview: draft.result }),
          () => { setSaved(true); setCursor(undefined); drafts.refresh(); }).catch(() => undefined);
      }}>Save rent review draft</button>}
      <Status message={save.failure ?? ""} error={Boolean(save.failure)} />
    </section> : null}
    {drafts.failure ? <Status message={drafts.failure} error /> : null}
    {drafts.data?.rows.length ? <ul>
      {drafts.data.rows.map(row => <li key={String(row["id"])}>
        {typeof row["proposedRentCents"] === "number" ? euro.format(row["proposedRentCents"] / 100) : "Rent unavailable"}
        {" · "}{registerText(row["proposedEffectiveOn"])} · {humanise(registerText(row["status"]) ?? "")}
      </li>)}
    </ul> : null}
    {cursor ? <button type="button" className="secondary" onClick={() => { setCursor(undefined); }}>Latest drafts</button> : null}
    {drafts.data?.next ? <button type="button" className="secondary" onClick={() => { setCursor(drafts.data?.next); }}>Older drafts</button> : null}
  </section>;
}

function RentReviewEvidence({ label, prefix, documents }: { readonly label: string; readonly prefix: string; readonly documents: readonly Row[] }) {
  return <fieldset>
    <legend>{label}</legend>
    <label>Evidence date <input type="date" name={`${prefix}-date`} required /></label>
    <label>Reviewed evidence <select name={`${prefix}-document`} required>
      <option value="">Select a document</option>
      {documents.map(document => <option key={String(document["id"])} value={String(document["id"])}>{registerText(document["filename"])}</option>)}
    </select></label>
  </fieldset>;
}
