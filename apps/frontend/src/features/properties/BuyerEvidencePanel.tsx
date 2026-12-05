import { useCallback, useMemo, useState } from "react";
import type { PropertyClient, WorkRecord } from "../../adapters/property-client.js";
import type { StaffMember } from "../../adapters/people-client.js";
import { registerObject, registerRecord, registerRecords, registerText } from "../../adapters/property-register-client.js";
import { localDateTimeInputIso } from "../../shared/date-time.js";
import { formText, Status } from "./internal.js";
import { humanise } from "./model.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";
import { BuyerEvidenceReview } from "./BuyerEvidenceReview.js";
import { BuyerEvidenceInvite } from "./BuyerEvidenceInvite.js";

const itemsByPurpose = {
  financial_readiness: ["proof_of_funds", "mortgage_approval"],
  customer_due_diligence: ["identity", "address"],
} as const;
const classifications: Readonly<Record<string, string>> = {
  proof_of_funds: "financial_evidence", mortgage_approval: "financial_evidence",
  identity: "identification", address: "address_evidence",
};

interface BuyerEvidencePanelProps {
  readonly client: PropertyClient;
  readonly record: WorkRecord;
  readonly administrator: boolean;
  readonly loadStaff?: (signal: AbortSignal) => Promise<readonly StaffMember[]>;
}

export function BuyerEvidencePanel(props: BuyerEvidencePanelProps) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Buyer evidence</summary>
    {open ? <BuyerEvidenceRequests {...props} /> : null}
  </details>;
}

function BuyerEvidenceRequests({ client, record, administrator, loadStaff }: BuyerEvidencePanelProps) {
  const [purpose, setPurpose] = useState<keyof typeof itemsByPurpose>("financial_readiness");
  const [validation, setValidation] = useState("");
  const operation = useMemo(() => (name: string, input: Readonly<Record<string, unknown>>, options?: {
    readonly key?: string; readonly signal?: AbortSignal;
  }) => client.mutate(name, input, options?.key, options?.signal), [client]);
  const contextKind = record.kind === "requirement" ? "requirement" : "offer";
  const load = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("buyer_evidence.request.list",
      { contextKind, contextId: record.id, limit: 50 }, { signal }));
    return {
      records: registerRecords(result["records"]).map(registerRecord),
      contextBuyerKind: result["contextBuyerKind"],
      members: result["memberChoices"] === undefined ? [] : registerRecords(result["memberChoices"]).flatMap(value => {
        const member = registerObject(value);
        const memberId = registerText(member["id"]), name = registerText(member["name"]);
        return memberId && name ? [{ id: memberId, name }] : [];
      }),
    };
  }, [contextKind, operation, record.id]);
  const requests = useRegisterResource(load);
  const mutation = useRegisterMutation(operation);
  const joint = requests.data?.contextBuyerKind === "party_group";
  const members = requests.data?.members ?? [];
  const canCreate = requests.data && requests.data.contextBuyerKind !== null && (!joint || members.length > 0);
  return <>
    <p>Track collection separately from the due diligence decision. Requests are recorded for staff.</p>
    {requests.loading ? <Status message="Loading evidence requests…" /> : null}
    {requests.failure ? <div>
      <Status message={requests.failure} error />
      <button type="button" className="secondary" onClick={requests.refresh}>Retry</button>
    </div> : null}
    {requests.data?.records.map(request => <EvidenceRequest key={request.id} request={request} operation={operation}
      administrator={administrator} refresh={requests.refresh} {...loadStaff ? { loadStaff } : {}} />)}
    {joint && members.length === 0 ? <Status message="The buyer group has no current individual members." /> : null}
    {canCreate ? <form onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const expiry = formText(form, "expiry");
      const memberPersonId = formText(form, "memberPersonId");
      const selected = itemsByPurpose[purpose].filter(item => form.getAll("item").includes(item));
      if (joint && !members.some(member => member.id === memberPersonId)) {
        setValidation("Choose a current buyer group member.");
        return;
      }
      if (!expiry || !selected.length) {
        setValidation("Choose at least one evidence item and enter an expiry.");
        return;
      }
      setValidation("");
      mutation.run("buyer_evidence.request.create", () => {
        const expiresAt = localDateTimeInputIso(expiry);
        if (!expiresAt) throw new RangeError("Choose a valid expiry.");
        return { contextKind, contextId: record.id, expectedContextRevision: record.revision,
          ...(joint ? { memberPersonId } : {}),
          purpose, requestedItems: selected, expiresAt };
      }, requests.refresh).catch(() => undefined);
    }}>
      {joint ? <label>Buyer group member <select name="memberPersonId" required>
        <option value="">Select a buyer</option>
        {members.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
      </select></label> : null}
      <label>Purpose <select value={purpose} onChange={event => {
        setPurpose(event.target.value === "customer_due_diligence" ? "customer_due_diligence" : "financial_readiness");
      }}>
        <option value="financial_readiness">Financial readiness</option>
        <option value="customer_due_diligence">Customer due diligence</option>
      </select></label>
      <fieldset><legend>Items to collect</legend>
        {itemsByPurpose[purpose].map(item => <label key={item}><input name="item" type="checkbox" value={item} />{humanise(item)}</label>)}
      </fieldset>
      <label>Request expires <input name="expiry" type="datetime-local" required /></label>
      <Status message={validation || mutation.failure || ""} error={Boolean(validation || mutation.failure)} />
      <button type="submit" className="secondary" disabled={mutation.busy}>Record evidence request</button>
    </form> : null}
  </>;
}

type EvidenceOperation = Parameters<typeof useRegisterMutation>[0];

function EvidenceRequest({ request, operation, administrator, refresh, loadStaff }: {
  readonly request: ReturnType<typeof registerRecord>;
  readonly operation: EvidenceOperation;
  readonly administrator: boolean;
  readonly refresh: () => void;
  readonly loadStaff?: BuyerEvidencePanelProps["loadStaff"];
}) {
  const mutation = useRegisterMutation(operation);
  const data = request.data;
  const items = registerRecords(data["items"]).map(registerObject);
  const status = registerText(data["status"]);
  const complete = items.every(item => registerText(item["receivedAt"]));
  const decision = data["decision"] ? registerObject(data["decision"]) : undefined;
  const reviewDueOn = registerText(decision?.["reviewDueOn"]);
  const portalStatus = registerText(data["portalStatus"]);
  const buyerLabel = registerText(data["buyerLabel"]);
  const close = (outcome: "completed" | "cancelled") => {
    mutation.run("buyer_evidence.request.close", () => ({
      id: request.id, expectedRevision: request.revision, outcome,
    }), refresh).catch(() => undefined);
  };
  return <section>
    <h4>{humanise(registerText(data["purpose"]) ?? "")}{buyerLabel ? ` · ${buyerLabel}` : ""}</h4>
    <p>{humanise(status ?? "")} · expires {registerText(data["expiresAt"])?.slice(0, 10)}</p>
    {decision ? <p>{humanise(registerText(decision["outcome"]) ?? "")} · reviewed {registerText(decision["madeAt"])?.slice(0, 10)}
      {reviewDueOn ? ` · next review ${reviewDueOn}` : ""}</p> : null}
    <ul>{items.map(entry => {
      const item = registerText(entry["item"]) ?? "";
      const received = registerText(entry["receivedAt"]);
      const uploadStatus = registerText(entry["uploadStatus"]);
      return <li key={item}>{humanise(item)} · {received ? "Received" : "Outstanding"}
        {uploadStatus ? ` · Upload ${humanise(uploadStatus)}` : null}
        {!received && status === "open" && administrator ? <EvidenceAttachment
          item={item} request={request} operation={operation} refresh={refresh} /> : null}
      </li>;
    })}</ul>
    {administrator && data["buyerPartyKind"] === "person" && portalStatus ?
      <BuyerEvidenceInvite request={request} operation={operation} refresh={refresh} /> : null}
    {(status === "open" || status === "completed") && items.some(item => registerText(item["receivedAt"])) ?
      <BuyerEvidenceReview request={request} administrator={administrator} operation={operation} onDecision={refresh}
        {...loadStaff ? { loadStaff } : {}} /> : null}
    <Status message={mutation.failure ?? ""} error={Boolean(mutation.failure)} />
    {status === "open" || status === "expired" ? <button type="button" className="secondary"
      disabled={mutation.busy} onClick={() => { close("cancelled"); }}>Cancel request</button> : null}
    {status === "open" && complete ? <button type="button" className="secondary"
      disabled={mutation.busy} onClick={() => { close("completed"); }}>Mark collection complete</button> : null}
  </section>;
}

function EvidenceAttachment({ item, request, operation, refresh }: {
  readonly item: string; readonly request: ReturnType<typeof registerRecord>;
  readonly operation: EvidenceOperation; readonly refresh: () => void;
}) {
  const [open, setOpen] = useState(false);
  const mutation = useRegisterMutation(operation);
  const load = useCallback(async (signal: AbortSignal) => {
    if (!open || !classifications[item]) return [];
    const result = registerObject(await operation("document.search", {
      ownerKind: request.data["buyerPartyKind"], ownerId: request.data["buyerPartyId"], classification: classifications[item], limit: 50,
    }, { signal }));
    return registerRecords(result["documents"]).map(registerObject).filter(document =>
      document["accessLevel"] === "restricted" && document["verificationStatus"] !== "rejected");
  }, [item, open, operation, request.data]);
  const documents = useRegisterResource(load);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Attach existing evidence</summary>
    {open && documents.loading ? <Status message="Loading restricted documents…" /> : null}
    {documents.failure ? <Status message={documents.failure} error /> : null}
    {documents.data?.length ? <form onSubmit={event => {
      event.preventDefault();
      const selection = formText(new FormData(event.currentTarget), "document");
      const document = documents.data?.find(entry => entry["id"] === selection);
      if (!document) return;
      mutation.run("buyer_evidence.request.attach", () => ({
        id: request.id, expectedRevision: request.revision, item, documentId: document["id"],
        expectedDocumentVersion: document["revision"], expectedDocumentDigest: document["digest"],
      }), refresh).catch(() => undefined);
    }}>
      <label>Document <select required name="document">
        <option value="">Select a document</option>
        {documents.data.map(document => <option key={String(document["id"])} value={String(document["id"])}>
          {String(document["filename"])}
        </option>)}
      </select></label>
      <Status message={mutation.failure ?? ""} error={Boolean(mutation.failure)} />
      <button type="submit" className="secondary" disabled={mutation.busy}>Record receipt</button>
    </form> : open && documents.data ? <Status message="No matching restricted documents are on file." /> : null}
  </details>;
}
