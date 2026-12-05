import { useRef, useState, type SubmitEvent } from "react";
import type { PropertyClient, WorkRecord } from "../../adapters/property-client.js";
import { errorMessage, formText, Status, stringValue } from "./internal.js";

type RentPeriod = { readonly start: string; readonly endExclusive: string; readonly rentCents: number };
const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });

export function RentSchedulePreview({ client, record }: {
  readonly client: PropertyClient;
  readonly record: WorkRecord;
}) {
  const [periods, setPeriods] = useState<readonly RentPeriod[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const inFlight = useRef(false);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    const values = new FormData(event.currentTarget);
    inFlight.current = true;
    setBusy(true);
    setFailure("");
    setPeriods([]);
    try {
      const result = await client.mutate<{ periods: readonly RentPeriod[] }>(
        "managed_tenancy.rent_schedule.preview",
        { transactionId: record.id, expectedRevision: record.revision,
          firstPeriodStart: formText(values, "start"), periodCount: Number(formText(values, "count")) },
      );
      setPeriods(result.periods);
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <details>
    <summary>Preview rent schedule</summary>
    <p>Use the first full rent period in the agreement to calculate subsequent dates. The preview creates no charges.</p>
    <form onSubmit={event => {
      submit(event).catch((error: unknown) => { setFailure(errorMessage(error)); });
    }}>
      <label>First period starts
        <input type="date" name="start" disabled={busy} required
          defaultValue={stringValue(record.data, "intendedCommencementDate")} />
      </label>
      <label>Number of periods
        <input type="number" name="count" min="1" max="24" defaultValue="3" disabled={busy} required />
      </label>
      <button type="submit" className="secondary" disabled={busy}>
        {busy ? "Preparing preview…" : "Preview periods"}
      </button>
    </form>
    <Status message={failure} error={Boolean(failure)} />
    {periods.length ? <table>
      <thead><tr><th scope="col">Period starts</th><th scope="col">Next period starts</th><th scope="col">Rent</th></tr></thead>
      <tbody>{periods.map(period => <tr key={period.start}>
        <td><time dateTime={period.start}>{period.start}</time></td>
        <td><time dateTime={period.endExclusive}>{period.endExclusive}</time></td>
        <td>{euro.format(period.rentCents / 100)}</td>
      </tr>)}</tbody>
    </table> : null}
  </details>;
}
