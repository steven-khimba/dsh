import { useCallback, useState } from "react";
import { registerObject, registerRecords, registerText, type PropertyRegisterClient, type RegisterRecord } from "../../adapters/property-register-client.js";
import { Status } from "./internal.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

const declaration = "I reviewed the final reconciliations and zero balances for this tenancy and confirm financial closure.";
type Props = { readonly tenancy: RegisterRecord; readonly operation: PropertyRegisterClient };

export function TenancyFinancialClose(props: Props) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Financial closure</summary>
    {open ? <FinancialCloseReview {...props} /> : null}
  </details>;
}

function FinancialCloseReview({ tenancy, operation }: Props) {
  const load = useCallback(async (signal: AbortSignal) => registerObject(await operation("managed_tenancy.financial_close.review", {
    tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision,
  }, { signal })), [operation, tenancy.id, tenancy.revision]);
  const review = useRegisterResource(load);
  const close = useRegisterMutation(operation);
  const result = review.data;
  const closure = result?.["state"] === "closed" ? registerObject(result["closure"]) : null;
  const proof = closure ? registerObject(closure["proof"])
    : result?.["state"] === "ready" ? registerObject(result["proof"]) : null;
  const blockers = result ? registerRecords(result["blockers"] ?? []) : [];

  return <section>
    {review.loading ? <Status message="Checking the reconciliations and tenancy balances…" /> : null}
    {review.failure ? <Status message={review.failure} error /> : null}
    {closure ? <Status message={`Financial closure recorded on ${registerText(closure["closedAt"])?.slice(0, 10) ?? ""}.`} /> : null}
    {blockers.length ? <>
      {closure ? <p>The current balances or evidence need review following financial closure.</p> : null}
      <ul>{blockers.map(blocker => <li key={String(blocker)}>{registerText(blocker)}</li>)}</ul>
    </> : null}
    {proof ? <>
      <p>Occupation ended on {registerText(proof["lastOccupiedOn"])}. The review covered {String(proof["chargeCount"])} rent periods.</p>
      <ul>{registerRecords(proof["reconciliations"]).map(registerObject).map(reconciliation => <li key={String(reconciliation["id"])}>
        Client bank reconciled through {registerText(reconciliation["periodEnd"])} · Reference {registerText(reconciliation["id"])}
      </li>)}</ul>
    </> : null}
    {proof && !closure ? <form key={String(proof["ledgerRevision"])} onSubmit={event => {
      event.preventDefault();
      close.run("managed_tenancy.financial_close.confirm", () => ({
        tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision, expectedProof: proof, reviewDeclaration: declaration,
      }), review.refresh).catch(() => undefined);
    }}>
      <label><input type="checkbox" required />{declaration}</label>
      <button type="submit" className="secondary" disabled={close.busy || review.loading}>Confirm financial closure</button>
    </form> : null}
    <Status message={close.failure ?? ""} error={Boolean(close.failure)} />
    {!closure && !review.loading ? <button type="button" className="secondary" disabled={close.busy}
      onClick={review.refresh}>Refresh financial review</button> : null}
  </section>;
}
