import { useCallback, useState } from "react";
import {
  encodeSignedReport, registerObject, registerRecord, registerRecords, registerText, type PropertyRegisterClient, type RegisterRecord,
} from "../../adapters/property-register-client.js";
import { errorMessage, formText, Status } from "./internal.js";
import { humanise } from "./model.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

type Props = { readonly tenancy: RegisterRecord; readonly operation: PropertyRegisterClient };
type Row = ReturnType<typeof registerObject>;
type Change = "lease_variation" | "renewal" | "occupant" | "ownership_shares";
const prefix = "managed_tenancy.effective_changes.";
const declaration = "I verified the effective date and recorded terms against the signed evidence for this tenancy.";
const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });

function hundredths(value: string) {
  if (!/^\d{1,12}(?:\.\d{1,2})?$/u.test(value)) throw new Error("Enter a number with up to two decimal places.");
  const [whole = "", fraction = ""] = value.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

export function TenancyEffectiveChanges(props: Props) {
  const [open, setOpen] = useState(false);
  return <details className="property-register-section" onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Reviewed tenancy changes</summary>
    {open ? <ChangeRecords {...props} /> : null}
  </details>;
}

function ChangeRecords({ tenancy, operation }: Props) {
  const [changeType, setChangeType] = useState<Change>("lease_variation");
  const [query, setQuery] = useState("");
  const [people, setPeople] = useState<RegisterRecord[]>([]);
  const [searching, setSearching] = useState(false);
  const [peopleError, setPeopleError] = useState<string>();
  const read = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation(prefix + "list", {
      tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision,
    }, { signal }));
    return {
      lettingId: registerText(result["lettingId"]), ended: result["occupationEnded"] === true,
      today: registerText(result["today"]) ?? "",
      evidence: registerRecords(result["evidence"]).map(registerObject),
      landlords: registerRecords(result["landlords"]).map(registerObject),
      records: registerRecords(result["records"]).map(registerRecord),
    };
  }, [operation, tenancy.id, tenancy.revision]);
  const resource = useRegisterResource(read);
  const save = useRegisterMutation(operation);
  const upload = useRegisterMutation(operation);
  const data = resource.data;

  function readChange(fields: FormData, landlords: readonly Row[]) {
    if (changeType === "occupant") {
      const person = people.find(record => record.id === formText(fields, "partyId"));
      if (!person) throw new Error("Choose the exact occupier contact.");
      return { type: changeType, partyId: person.id, partyRevision: person.revision, event: formText(fields, "event") };
    }
    if (changeType === "ownership_shares") {
      return { type: changeType, shares: landlords.map(landlord => ({
        landlordId: landlord["id"], landlordRevision: landlord["revision"],
        shareBasisPoints: hundredths(formText(fields, `share-${registerText(landlord["id"]) ?? ""}`)),
      })) };
    }
    return { type: changeType, agreedRentCents: hundredths(formText(fields, "rent")),
      termEndExclusive: formText(fields, "end") || null, rentFrequency: formText(fields, "frequency") };
  }

  return <>
    {resource.loading ? <Status message="Loading reviewed tenancy changes…" /> : null}
    {resource.failure ? <>
      <Status message={resource.failure} error />
      <button type="button" className="secondary" onClick={resource.refresh}>Retry tenancy changes</button>
    </> : null}
    {data?.records.length ? <ul>
      {data.records.map(record => {
        const change = registerObject(record.data["change"]);
        const effectiveOn = registerText(record.data["effectiveOn"]) ?? "";
        const label = change["type"] === "occupant" ? `Occupier ${registerText(change["event"]) ?? ""}`
          : humanise(registerText(change["type"]) ?? "");
        return <li key={record.id}><details>
          <summary>{label} · {effectiveOn} · {effectiveOn > data.today ? "Scheduled" : "Recorded"}</summary>
          <p>Source {registerText(record.data["reference"])} · Signed {registerText(record.data["signedOn"])}</p>
          {typeof change["agreedRentCents"] === "number" ? <p>
            Reviewed rent {euro.format(change["agreedRentCents"] / 100)} · {humanise(registerText(change["rentFrequency"]) ?? "")}
            {change["termEndExclusive"] ? <> · Term ends before {registerText(change["termEndExclusive"])}</> : null}
          </p> : null}
          {change["type"] === "ownership_shares" ? <ul>
            {registerRecords(change["shares"]).map(registerObject).map(share => {
              const label = data.landlords.find(landlord => landlord["id"] === share["landlordId"])?.["label"] ?? share["landlordId"];
              const points = share["shareBasisPoints"];
              return <li key={registerText(share["landlordId"])}>{registerText(label)}
                {typeof points === "number" ? <> · {points / 100}%</> : null}</li>;
            })}
          </ul> : null}
        </details></li>;
      })}
    </ul> : data ? <Status message="No signed changes recorded." /> : null}
    {data?.lettingId && !data.ended ? <>
      <form onSubmit={event => {
        event.preventDefault();
        const element = event.currentTarget;
        const file = new FormData(element).get("evidence");
        upload.run("document.create", async () => {
          if (!(file instanceof File) || file.size > 5_000_000) throw new Error("Choose a reviewed PDF up to 5 MB.");
          return { ownerKind: "letting_transaction", ownerId: data.lettingId,
            classification: "correspondence", source: "tenancy_effective_change_evidence", verificationStatus: "reviewed",
            accessLevel: "restricted", filename: file.name, contentType: "application/pdf", contentBase64: await encodeSignedReport(file) };
        }, () => { element.reset(); resource.refresh(); }).catch(() => undefined);
      }}>
        <fieldset className="property-register-fields" disabled={upload.busy}>
          <legend>File signed change evidence</legend>
          <label>Reviewed signed change PDF <input type="file" name="evidence" accept=".pdf,application/pdf" required /></label>
          <label><input type="checkbox" required />I reviewed the signatures and matched the document to this tenancy.</label>
          <Status message={upload.failure ?? ""} error={Boolean(upload.failure)} />
          <button type="submit" className="secondary">File signed evidence</button>
        </fieldset>
      </form>
      <form onSubmit={event => {
        event.preventDefault();
        const element = event.currentTarget;
        const fields = new FormData(element);
        save.run(prefix + "record", () => {
          const file = data.evidence.find(row => row["id"] === formText(fields, "documentId"));
          if (!file) throw new Error("Select the signed evidence.");
          return { tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision, basis: {
            change: readChange(fields, data.landlords), effectiveOn: formText(fields, "effectiveOn"),
            signedOn: formText(fields, "signedOn"), reference: formText(fields, "reference"), declaration,
            evidence: { documentId: file["id"], documentVersion: file["version"], documentDigest: file["digest"],
              receivedOn: formText(fields, "receivedOn") },
          } };
        }, () => { element.reset(); resource.refresh(); }).catch(() => undefined);
      }}>
        <fieldset className="property-register-fields" disabled={save.busy}>
          <legend>Record effective change</legend>
          <label>Reviewed change <select value={changeType} onChange={event => { setChangeType(event.target.value as Change); }}>
            <option value="lease_variation">Signed lease variation</option><option value="renewal">Signed renewal</option>
            <option value="occupant">Non-contractual occupier</option><option value="ownership_shares">Existing landlord shares</option>
          </select></label>
          {changeType === "lease_variation" || changeType === "renewal" ? <>
            <label>Reviewed rent (€) <input name="rent" inputMode="decimal" required /></label>
            <label>Rent frequency <select name="frequency">
              <option value="month">Monthly</option><option value="week">Weekly</option>
              <option value="quarter">Quarterly</option><option value="year">Yearly</option>
            </select></label>
            <label>First date outside the new term <input name="end" type="date" required={changeType === "renewal"} /></label>
          </> : null}
          {changeType === "occupant" ? <>
            <label>Find occupier contact <input disabled={searching} value={query} onChange={event => {
              setQuery(event.target.value);
              setPeople([]);
            }} /></label>
            <button type="button" className="secondary" disabled={searching || !query.trim()} onClick={() => {
              setSearching(true);
              setPeopleError(undefined);
              operation("party.search", { query: query.trim(), limit: 10 }).then(result => {
                setPeople(registerRecords(result).map(registerObject).filter(row => row["kind"] === "person").map(registerRecord));
              }).catch((error: unknown) => { setPeopleError(errorMessage(error)); }).finally(() => { setSearching(false); });
            }}>Search occupier contacts</button>
            <Status message={peopleError ?? ""} error={Boolean(peopleError)} />
            <label>Occupier contact <select name="partyId" defaultValue="" required>
              <option value="">Select a contact</option>
              {people.map(person => <option key={person.id} value={person.id}>{registerText(person.data["displayName"])}</option>)}
            </select></label>
            <label>Occupancy event <select name="event">
              <option value="joined">Joined household</option><option value="left">Left household</option>
            </select></label>
          </> : null}
          {changeType === "ownership_shares" ? data.landlords.map(landlord => <label key={registerText(landlord["id"])}>
            {registerText(landlord["label"])} share (%) <input name={`share-${registerText(landlord["id"]) ?? ""}`}
              inputMode="decimal" required />
          </label>) : null}
          <label>Effective date <input name="effectiveOn" type="date" required /></label>
          <label>Signed on <input name="signedOn" type="date" required /></label>
          <label>Signed evidence received on <input name="receivedOn" type="date" required /></label>
          <label>Change reference <input name="reference" maxLength={200} required /></label>
          <label>Signed change evidence <select name="documentId" defaultValue="" required>
            <option value="">Select reviewed evidence</option>
            {data.evidence.map(file => <option key={registerText(file["id"])} value={registerText(file["id"]) ?? ""}>
              {registerText(file["filename"])}</option>)}
          </select></label>
          <label><input type="checkbox" required />{declaration}</label>
          <Status message={save.failure ?? ""} error={Boolean(save.failure)} />
          <button className="secondary" type="submit">Save reviewed change</button>
        </fieldset>
      </form>
    </> : null}
  </>;
}
