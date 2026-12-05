import { describe, expect, it } from "vitest";
import { fixedAgencyFeeFieldValues, fixedAgencyFeeInput, fixedAgencyFeeReviewDeclaration } from
  "../apps/frontend/src/features/properties/MandateFeeAuthorityFields.js";

function exactFeeForm() {
  const data = new FormData();
  data.set("fixedAgencyFeeEnabled", "on");
  data.set("service", "ongoing_management");
  data.set("fixedAgencyFeeDescription", "Monthly management fee");
  data.set("fixedAgencyFeeChargeBasis", "per_rent_period");
  data.set("fixedAgencyFeeMaximumOccurrences", "12");
  data.set("fixedAgencyFeeTrigger", "service_period_completed");
  data.set("fixedAgencyFeeNet", "100.00");
  data.set("fixedAgencyFeeVatRate", "23");
  data.set("fixedAgencyFeeVat", "23.00");
  data.set("fixedAgencyFeeGross", "123.00");
  data.set("fixedAgencyFeeReviewed", "on");
  return data;
}

describe("fixed agency fee mandate input", () => {
  it("records exact euro and VAT facts without inference", () => {
    const fixedAgencyFeeAuthority = {
        version: "fixed-agency-fee-v1", currency: "EUR", description: "Monthly management fee",
        chargeBasis: "per_rent_period", maximumOccurrences: 12, becomesPayableWhen: "service_period_completed",
        netCents: 10_000, vatRateBasisPoints: 2_300, vatCents: 2_300, grossCents: 12_300,
        clientMoneyApplicationAuthorised: true,
      } as const;
    expect(fixedAgencyFeeInput(exactFeeForm(), "landlord")).toEqual({ fixedAgencyFeeAuthority, fixedAgencyFeeReviewDeclaration });
    expect(fixedAgencyFeeFieldValues(fixedAgencyFeeAuthority)).toEqual({
      commission_fee_and_payment: "Monthly management fee. €100.00 net plus €23.00 VAT (€123.00 gross); per_rent_period; payable on service_period_completed; maximum 12 occurrence(s); application from client money expressly authorised.",
      vat: "23.00% VAT; €23.00 per occurrence.",
    });
  });

  it("fails closed for mismatched totals, missing management scope, or non-landlord appointments", () => {
    const mismatch = exactFeeForm();
    mismatch.set("fixedAgencyFeeGross", "124.00");
    expect(() => fixedAgencyFeeInput(mismatch, "landlord")).toThrow(/gross fee must equal/i);
    const noScope = exactFeeForm();
    noScope.delete("service");
    expect(() => fixedAgencyFeeInput(noScope, "landlord")).toThrow(/ongoing management/i);
    expect(() => fixedAgencyFeeInput(exactFeeForm(), "seller")).toThrow(/only for landlord/i);
  });

  it("leaves older and unrelated mandates explicitly without fixed fee authority", () => {
    expect(fixedAgencyFeeInput(new FormData(), "landlord")).toEqual({
      fixedAgencyFeeAuthority: null, fixedAgencyFeeReviewDeclaration: null,
    });
  });
});
