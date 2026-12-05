import { humanise } from "./model.js";

const appointmentServices = {
  seller: ["marketing", "viewings", "offer_handling"],
  landlord: ["marketing", "viewings", "offer_handling", "letting_handover", "ongoing_management", "rent_collection", "repairs", "inspections"],
  purchasing_client: ["purchase_search", "viewings", "offer_handling"],
} as const;

export function MandateAuthorityFields({ appointmentType }: {
  readonly appointmentType: keyof typeof appointmentServices;
}) {
  return <fieldset>
    <legend>Authority granted by this agreement</legend>
    {appointmentServices[appointmentType].map(service => <label key={service}>
      <input type="checkbox" name="service" value={service} />{humanise(service)}
    </label>)}
    <label>Authority starts on<input type="date" name="authorityStartsOn" required /></label>
    <label>Authority ends on<input type="date" name="authorityEndsOn" /></label>
  </fieldset>;
}
