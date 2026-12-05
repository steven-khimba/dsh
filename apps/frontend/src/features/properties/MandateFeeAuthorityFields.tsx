import { useState } from "react";
import { formText } from "./internal.js";

export const fixedAgencyFeeReviewDeclaration = "I verified that the typed fixed fee, VAT, payment trigger, occurrence limit and permission to apply client money match the exact reviewed agreement.";

export interface FixedAgencyFeeAuthority {
  readonly version: "fixed-agency-fee-v1";
  readonly currency: "EUR";
  readonly description: string;
  readonly chargeBasis: "one_off" | "per_rent_period";
  readonly maximumOccurrences: number;
  readonly becomesPayableWhen: "tenancy_commenced" | "rent_received" | "service_period_completed";
  readonly netCents: number;
  readonly vatRateBasisPoints: number;
  readonly vatCents: number;
  readonly grossCents: number;
  readonly clientMoneyApplicationAuthorised: true;
}

const euro = (cents: number) => `€${(cents / 100).toFixed(2)}`;

export function fixedAgencyFeeFieldValues(fee: FixedAgencyFeeAuthority) {
  return {
    commission_fee_and_payment: `${fee.description}. ${euro(fee.netCents)} net plus ${euro(fee.vatCents)} VAT (${euro(fee.grossCents)} gross); ${fee.chargeBasis}; payable on ${fee.becomesPayableWhen}; maximum ${String(fee.maximumOccurrences)} occurrence(s); application from client money expressly authorised.`,
    vat: `${(fee.vatRateBasisPoints / 100).toFixed(2)}% VAT; ${euro(fee.vatCents)} per occurrence.`,
  };
}

function cents(value: string, label: string): number {
  if (!/^\d+(?:\.\d{1,2})?$/u.test(value)) throw new Error(`Enter ${label} as a positive euro amount with no more than two decimals.`);
  const [whole = "0", fractional = ""] = value.split(".");
  const amount = Number(whole) * 100 + Number(fractional.padEnd(2, "0"));
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error(`Enter a valid ${label}.`);
  return amount;
}

function basisPoints(value: string): number {
  if (!/^\d+(?:\.\d{1,2})?$/u.test(value)) throw new Error("Enter the exact VAT rate as a percentage with no more than two decimals.");
  const points = Math.round(Number(value) * 100);
  if (!Number.isInteger(points) || points < 0 || points > 10_000) throw new Error("Enter a VAT rate between 0% and 100%.");
  return points;
}

export function fixedAgencyFeeInput(data: FormData, appointmentType: string) {
  if (!data.has("fixedAgencyFeeEnabled")) return { fixedAgencyFeeAuthority: null, fixedAgencyFeeReviewDeclaration: null };
  if (appointmentType !== "landlord") throw new Error("Fixed management-fee authority is available only for landlord agreements.");
  if (!data.getAll("service").includes("ongoing_management")) throw new Error("Select ongoing management before recording a fixed management fee.");
  const chargeBasis = formText(data, "fixedAgencyFeeChargeBasis");
  const becomesPayableWhen = formText(data, "fixedAgencyFeeTrigger");
  if (chargeBasis !== "one_off" && chargeBasis !== "per_rent_period") throw new Error("Choose the fixed fee charge basis.");
  if (!(["tenancy_commenced", "rent_received", "service_period_completed"] as const).includes(becomesPayableWhen as never)) {
    throw new Error("Choose when the fixed fee becomes payable.");
  }
  const maximumOccurrences = Number(formText(data, "fixedAgencyFeeMaximumOccurrences"));
  if (!Number.isInteger(maximumOccurrences) || maximumOccurrences < 1 || maximumOccurrences > 1_200) {
    throw new Error("Enter an occurrence limit between 1 and 1,200.");
  }
  const authority: FixedAgencyFeeAuthority = {
    version: "fixed-agency-fee-v1", currency: "EUR", description: formText(data, "fixedAgencyFeeDescription").trim(),
    chargeBasis, maximumOccurrences, becomesPayableWhen: becomesPayableWhen as FixedAgencyFeeAuthority["becomesPayableWhen"],
    netCents: cents(formText(data, "fixedAgencyFeeNet"), "the net fee"),
    vatRateBasisPoints: basisPoints(formText(data, "fixedAgencyFeeVatRate")),
    vatCents: cents(formText(data, "fixedAgencyFeeVat"), "the VAT amount"),
    grossCents: cents(formText(data, "fixedAgencyFeeGross"), "the gross fee"),
    clientMoneyApplicationAuthorised: true,
  };
  if (!authority.description) throw new Error("Describe the exact fixed fee authorised by the agreement.");
  if (authority.netCents + authority.vatCents !== authority.grossCents) throw new Error("The gross fee must equal the exact net fee plus VAT.");
  if (authority.chargeBasis === "one_off" && authority.maximumOccurrences !== 1) throw new Error("A one-off fee must have an occurrence limit of one.");
  if (!data.has("fixedAgencyFeeReviewed")) throw new Error("Confirm that the typed fee matches the reviewed agreement.");
  return { fixedAgencyFeeAuthority: authority, fixedAgencyFeeReviewDeclaration };
}

export function MandateFeeAuthorityFields({ appointmentType }: { readonly appointmentType: string }) {
  const [enabled, setEnabled] = useState(false);
  if (appointmentType !== "landlord") return null;
  return <fieldset>
    <legend>Fixed management fee authority</legend>
    <label><input type="checkbox" name="fixedAgencyFeeEnabled" checked={enabled}
      onChange={event => { setEnabled(event.currentTarget.checked); }} />Record exact signed authority to apply this fee to client money</label>
    {enabled ? <>
      <p>This records the agreement terms only. It does not move or post money.</p>
      <label>Fee description<input name="fixedAgencyFeeDescription" maxLength={300} required /></label>
      <label>Charge basis<select name="fixedAgencyFeeChargeBasis" required defaultValue="">
        <option value="">Choose basis</option><option value="one_off">One-off</option><option value="per_rent_period">Per rent period</option>
      </select></label>
      <label>Maximum occurrences<input name="fixedAgencyFeeMaximumOccurrences" type="number" min="1" max="1200" step="1" required /></label>
      <label>Becomes payable when<select name="fixedAgencyFeeTrigger" required defaultValue="">
        <option value="">Choose trigger</option><option value="tenancy_commenced">Tenancy commenced</option>
        <option value="rent_received">Rent received</option><option value="service_period_completed">Service period completed</option>
      </select></label>
      <label>Net fee (€)<input name="fixedAgencyFeeNet" inputMode="decimal" pattern="[0-9]+(?:\\.[0-9]{1,2})?" required /></label>
      <label>VAT rate (%)<input name="fixedAgencyFeeVatRate" inputMode="decimal" pattern="[0-9]+(?:\\.[0-9]{1,2})?" required /></label>
      <label>VAT amount (€)<input name="fixedAgencyFeeVat" inputMode="decimal" pattern="[0-9]+(?:\\.[0-9]{1,2})?" required /></label>
      <label>Gross fee (€)<input name="fixedAgencyFeeGross" inputMode="decimal" pattern="[0-9]+(?:\\.[0-9]{1,2})?" required /></label>
      <label><input type="checkbox" name="fixedAgencyFeeReviewed" required />{fixedAgencyFeeReviewDeclaration}</label>
    </> : null}
  </fieldset>;
}
