import { useCallback, useState } from "react";
import { downloadRegisterFile, encodeSignedReport, registerObject, registerRecords, registerText, type PropertyRegisterClient, type RegisterRecord } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

type Row = ReturnType<typeof registerObject>;
type Evidence = { readonly documents: readonly Row[]; readonly addUploaded: (response: unknown) => void };
type Props = {
  readonly tenancy: RegisterRecord;
  readonly transactionId: string;
  readonly operation: PropertyRegisterClient;
  readonly drafts: readonly Row[];
  readonly evidence: Evidence;
};
const noticeSource = "rtb_external_notice_copy";
const acknowledgementSource = "rtb_external_notice_acknowledgement";
const noticeDeclaration = "I checked that this is the exact notice received by every named tenant on the recorded service date.";
const filingDeclaration = "I checked the external submission, the effective RTB receipt date and the acknowledgement against the official record.";

export function ResidentialNoticePacks(props: Props) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>RTB notice filing packs</summary>
    {open ? <NoticePacks {...props} /> : null}
  </details>;
}

function NoticePacks({ operation, tenancy, transactionId, drafts, evidence }: Props) {
  const [cursor, setCursor] = useState<Row>();
  const [openPack, setOpenPack] = useState<string>();
  const load = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("managed_tenancy.rtb.notice_pack.list", {
      tenancyId: tenancy.id, ...(cursor ? { cursor } : {}),
    }, { signal }));
    return { records: registerRecords(result["records"]).map(registerObject),
      next: result["next"] ? registerObject(result["next"]) : undefined };
  }, [cursor, operation, tenancy.id]);
  const packs = useRegisterResource(load);
  const upload = useRegisterMutation(operation);
  const create = useRegisterMutation(operation);
  const deadlineDrafts = drafts.filter(draft => registerObject(draft["result"])["kind"] !== "arrears_warning");
  const notices = evidence.documents.filter(document => document["source"] === noticeSource);
  const acknowledgements = evidence.documents.filter(document => document["source"] === acknowledgementSource);
  return <section>
    <p>Assemble the notice already received by the tenants and its saved RTB copy deadline. Serve and file outside DSH.</p>
    <a href="https://rtb.ie/renting/ending-a-tenancy/notice-of-termination-guides/" target="_blank" rel="noreferrer">RTB termination notice guidance</a>
    <details>
      <summary>File a notice or acknowledgement PDF</summary>
      <form onSubmit={event => {
        event.preventDefault();
        const form = event.currentTarget;
        const values = new FormData(form);
        upload.run("document.create", async () => {
          const file = values.get("file");
          if (!(file instanceof File)) throw new Error("Choose a reviewed PDF.");
          return { ownerKind: "letting_transaction", ownerId: transactionId, source: formText(values, "source"),
            classification: "correspondence", accessLevel: "restricted", verificationStatus: "reviewed",
            filename: file.name, contentType: "application/pdf", contentBase64: await encodeSignedReport(file) };
        }, response => { evidence.addUploaded(response); form.reset(); }).catch(() => undefined);
      }}>
        <label>Evidence type <select name="source">
          <option value={noticeSource}>Exact served notice</option>
          <option value={acknowledgementSource}>RTB acknowledgement</option>
        </select></label>
        <label>Notice pack PDF <input type="file" name="file" accept=".pdf,application/pdf" required /></label>
        <label><input type="checkbox" required />I reviewed this document against the original evidence for this letting.</label>
        <Status message={upload.failure ?? ""} error={Boolean(upload.failure)} />
        <button type="submit" className="secondary" disabled={upload.busy}>File notice pack evidence</button>
      </form>
    </details>
    {deadlineDrafts.length && notices.length ? <form onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      create.run("managed_tenancy.rtb.notice_pack.record", () => ({
        tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision, deadlineDraftId: formText(values, "clock"),
        notice: documentProof(values, notices), declaration: noticeDeclaration,
      }), () => { setCursor(undefined); packs.refresh(); }).catch(() => undefined);
    }}>
      <label>Saved RTB copy deadline <select name="clock" required>
        <option value="">Select a saved deadline</option>
        {deadlineDrafts.map(draft => {
          const result = registerObject(draft["result"]);
          return <option key={String(draft["id"])} value={String(draft["id"])}>
            {noticeLabel(result["kind"])} · served {registerText(result["tenantReceivedOn"])} · due {registerText(result["deadlineOn"])}
          </option>;
        })}
      </select></label>
      <DocumentFields title="Served notice PDF" dateLabel="Date the copy was reviewed" documents={notices} />
      <label><input type="checkbox" required />{noticeDeclaration}</label>
      <Status message={create.failure ?? ""} error={Boolean(create.failure)} />
      <button type="submit" className="secondary" disabled={create.busy}>Save RTB notice pack</button>
    </form> : <p>Save a notice copy deadline and file the exact served notice to create a pack.</p>}
    {packs.loading ? <Status message="Loading RTB notice packs…" /> : null}
    {packs.failure ? <Status message={packs.failure} error /> : null}
    {packs.data?.records.map(pack => {
      const packId = String(pack["id"]);
      return <NoticePack key={packId} pack={pack} operation={operation} documents={acknowledgements}
        refresh={packs.refresh} open={openPack === packId}
        onToggle={open => { setOpenPack(current => open ? packId : current === packId ? undefined : current); }} />;
    })}
    {cursor ? <button type="button" className="secondary" onClick={() => { setCursor(undefined); }}>First notice packs</button> : null}
    {packs.data?.next ? <button type="button" className="secondary" onClick={() => { setCursor(packs.data?.next); }}>Older notice packs</button> : null}
  </section>;
}

function noticeLabel(kind: unknown) {
  return kind === "termination_copy" ? "Termination notice" : "Rent review notice";
}

function documentProof(values: FormData, documents: readonly Row[]) {
  const document = documents.find(entry => entry["id"] === formText(values, "document"));
  if (!document) throw new Error("Select the reviewed evidence for this stage.");
  return { receivedOn: formText(values, "received"), documentId: document["id"],
    documentVersion: document["revision"], documentDigest: document["digest"] };
}

function DocumentFields({ title, dateLabel, documents }: { readonly title: string; readonly dateLabel: string; readonly documents: readonly Row[] }) {
  return <>
    <label>{title} <select name="document" required>
      <option value="">Select reviewed evidence</option>
      {documents.map(document => <option key={String(document["id"])} value={String(document["id"])}>{registerText(document["filename"])}</option>)}
    </select></label>
    <label>{dateLabel} <input name="received" type="date" required /></label>
  </>;
}

function NoticePack({ pack, documents, operation, refresh, open, onToggle }: {
  readonly pack: Row; readonly documents: readonly Row[]; readonly operation: PropertyRegisterClient; readonly refresh: () => void;
  readonly open: boolean; readonly onToggle: (open: boolean) => void;
}) {
  const acknowledge = useRegisterMutation(operation);
  const download = useRegisterMutation(operation);
  const notice = registerObject(pack["notice"]);
  const outcome = pack["receiptStatus"] === "received_within_window" ? "The RTB received the copy within the recorded window."
    : pack["receiptStatus"] === "received_after_window" ? "The RTB received the copy after the recorded window."
      : pack["receiptStatus"] === "requires_review" ? "The RTB receipt predates the tenant’s receipt. Review the official record."
        : "Awaiting external filing and acknowledgement evidence.";
  return <details open={open} onToggle={event => { onToggle(event.currentTarget.open); }}>
    <summary>{noticeLabel(pack["kind"])} · RTB deadline {registerText(pack["deadlineOn"])}</summary>
    <p>Tenant receipt {registerText(pack["tenantReceivedOn"])}. {outcome}</p>
    <button type="button" className="secondary" disabled={download.busy} onClick={() => {
      download.run("document.content", () => ({ documentId: notice["documentId"] }), result => {
        const response = registerObject(result);
        const metadata = registerObject(response["document"]);
        const filename = registerText(metadata["filename"]);
        const bytes = registerText(response["contentBase64"]);
        if (!filename || !bytes || metadata["id"] !== notice["documentId"] || metadata["revision"] !== notice["documentVersion"]
          || metadata["digest"] !== notice["documentDigest"]) throw new Error("This file differs from the reviewed notice version.");
        downloadRegisterFile(filename, bytes, "application/pdf");
      }).catch(() => undefined);
    }}>Download reviewed notice</button>
    <Status message={download.failure ?? ""} error={Boolean(download.failure)} />
    {pack["filedOn"] ? <dl>
      <dt>External submission</dt><dd>{registerText(pack["filedOn"])}</dd>
      <dt>RTB receipt</dt><dd>{registerText(pack["receivedByRtbOn"])}</dd>
      <dt>Acknowledgement</dt><dd>{registerText(pack["acknowledgedOn"])}</dd>
      <dt>Filing reference</dt><dd>{registerText(pack["filingReference"])}</dd>
    </dl> : documents.length ? <form onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      acknowledge.run("managed_tenancy.rtb.notice_pack.acknowledge", () => ({
        id: pack["id"], expectedRevision: pack["revision"], filing: {
          filedOn: formText(values, "filed"), receivedByRtbOn: formText(values, "rtb-received"),
          acknowledgement: documentProof(values, documents), filingReference: formText(values, "reference"),
          declaration: filingDeclaration,
        },
      }), refresh).catch(() => undefined);
    }}>
      <label>External submission date <input name="filed" type="date" required /></label>
      <label>RTB effective receipt date <input name="rtb-received" type="date" required /></label>
      <label>RTB filing reference <input name="reference" maxLength={100} required /></label>
      <DocumentFields title="RTB acknowledgement PDF" dateLabel="Acknowledgement received date" documents={documents} />
      <label><input type="checkbox" required />{filingDeclaration}</label>
      <Status message={acknowledge.failure ?? ""} error={Boolean(acknowledge.failure)} />
      <button type="submit" className="secondary" disabled={acknowledge.busy}>Record external RTB acknowledgement</button>
    </form> : <p>File the reviewed acknowledgement PDF to record external submission.</p>}
  </details>;
}
