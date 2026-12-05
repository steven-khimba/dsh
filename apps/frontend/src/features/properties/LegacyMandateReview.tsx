import { useRef, useState, type SubmitEvent } from "react";
import type { JsonRecord, PropertyClient } from "../../adapters/property-client.js";
import { encodeSignedReport } from "../../adapters/property-register-client.js";
import { errorMessage, formText, idempotencyKey, Status } from "./internal.js";
import { humanise } from "./model.js";
import { preparePendingCreate, type PendingCreate } from "./pending-create.js";
import { dublinDateTimeIso } from "./viewing-workflow.js";

const documentReview = "I reviewed this exact legacy PDF and did not infer current authority from its filename, historic activity or payments.";
const classificationReview = "I reviewed this exact legacy agreement and classified it without inferring current authority from historic activity, payments or filenames.";
const currentAuthorityReview = "I verified from the attached current client evidence that the exact parties, services, fee terms and authority remain current; this migration review is not a new agreement.";
const servicesByAppointment = {
  seller: ["marketing", "viewings", "offer_handling"],
  landlord: ["marketing", "viewings", "offer_handling", "letting_handover", "ongoing_management", "rent_collection", "repairs", "inspections"],
  purchasing_client: ["purchase_search", "viewings", "offer_handling"],
} as const;

interface LegacyDocument {
  readonly id: string;
  readonly filename: string;
  readonly revision: number;
  readonly digest: string;
  readonly contentType: string;
  readonly ownerKind: string;
  readonly ownerId: string;
  readonly source: string;
  readonly verificationStatus: string;
  readonly accessLevel: string;
}

interface LegacySubject {
  readonly appointmentType: "seller" | "landlord" | "purchasing_client";
  readonly ownerKind: "instruction" | "person";
  readonly ownerId: string;
  readonly instructionRevision: number | null;
  readonly clientPartyIds: readonly string[];
}

export function LegacyMandateReview({ client, subject, labels, onClassified }: {
  readonly client: Pick<PropertyClient, "mutate">;
  readonly subject: LegacySubject;
  readonly labels: ReadonlyMap<string, string>;
  readonly onClassified: (record: unknown) => void;
}) {
  const [documents, setDocuments] = useState<readonly LegacyDocument[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ readonly message: string; readonly error?: boolean }>();
  const [classification, setClassification] = useState<"verified_current" | "historical_evidence" | "requires_reengagement">("requires_reengagement");
  const pending = useRef<PendingCreate | undefined>(undefined);
  const { appointmentType, ownerKind, ownerId, instructionRevision } = subject;
  const signatoryIds = [...new Set(subject.clientPartyIds)];
  const operationSubject = ownerKind === "instruction"
    ? { appointmentType, instructionId: ownerId, expectedInstructionRevision: instructionRevision }
    : { appointmentType, clientPartyIds: subject.clientPartyIds, ownerPartyId: ownerId };
  const agreements = documents.filter(document => document.source === "mandate_legacy_agreement");
  const authorityEvidence = documents.filter(document => document.source === "mandate_legacy_current_authority_evidence");

  const partyLabel = (id: string, index: number) => labels.get(id) ?? `Signatory ${String(index + 1)} · ${id}`;

  async function load() {
    if (loaded || busy) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      const result = await client.mutate<{ documents: readonly LegacyDocument[] }>("mandate.legacy_document.list", operationSubject);
      const scoped = result.documents.filter(document => document.ownerKind === ownerKind && document.ownerId === ownerId
        && document.contentType === "application/pdf" && document.accessLevel === "restricted"
        && document.verificationStatus === "reviewed"
        && ["mandate_legacy_agreement", "mandate_legacy_current_authority_evidence"].includes(document.source));
      setDocuments(scoped);
      setLoaded(true);
    } catch (error) {
      setFeedback({ message: errorMessage(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  function selectedFile(data: FormData): File {
    const file = data.get("agreement");
    if (!(file instanceof File) || !file.size || file.size > 20 * 1024 * 1024 || !/\.pdf$/iu.test(file.name)) {
      throw new Error("Choose a PDF up to 20 MB.");
    }
    return file;
  }

  async function attach(form: HTMLFormElement, role: "legacy_agreement" | "legacy_current_authority_evidence") {
    if (busy) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      const file = selectedFile(new FormData(form));
      if (await file.slice(0, 5).text() !== "%PDF-") throw new Error("Choose a valid PDF.");
      const document = (await client.mutate<{ document: LegacyDocument }>("mandate.legacy_document.upload", {
        ...operationSubject, role, filename: file.name, contentBase64: await encodeSignedReport(file), reviewDeclaration: documentReview,
      }, idempotencyKey("mandate-legacy-attachment"))).document;
      const expectedSource = role === "legacy_agreement" ? "mandate_legacy_agreement" : "mandate_legacy_current_authority_evidence";
      if (document.ownerKind !== ownerKind || document.ownerId !== ownerId || document.source !== expectedSource
        || document.contentType !== "application/pdf" || document.accessLevel !== "restricted"
        || document.verificationStatus !== "reviewed") {
        throw new Error("The CRM returned legacy evidence for a different record.");
      }
      setDocuments(current => [document, ...current.filter(item => item.id !== document.id)]);
      setLoaded(true);
      form.reset();
      setFeedback({ message: role === "legacy_agreement" ? "Legacy agreement attached for migration review."
        : "Current authority evidence attached for migration review." });
    } catch (error) {
      setFeedback({ message: errorMessage(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  function timestamp(value: string): string {
    return dublinDateTimeIso(value);
  }

  async function classify(form: HTMLFormElement) {
    if (busy) return;
    const data = new FormData(form);
    const agreement = agreements.find(document => document.id === formText(data, "legacyAgreement"));
    if (!agreement) {
      setFeedback({ message: "Choose the exact reviewed legacy agreement PDF.", error: true });
      return;
    }
    const verified = classification === "verified_current";
    const evidence = verified ? authorityEvidence.find(document => document.id === formText(data, "currentAuthorityEvidence")) : undefined;
    if (verified && !evidence) {
      setFeedback({ message: "Choose separate current client evidence.", error: true });
      return;
    }
    const input: JsonRecord = {
      ...operationSubject, classification,
      agreementDocumentId: agreement.id, expectedAgreementDocumentVersion: agreement.revision,
      expectedAgreementDocumentDigest: agreement.digest,
      agreementDate: formText(data, "agreementDate") || null,
      serviceCommencedDate: formText(data, "serviceCommencedDate") || null,
      licenseeSignedAt: timestamp(formText(data, "licenseeSignedAt")),
      deliveredAt: verified ? timestamp(formText(data, "deliveredAt")) : null,
      clientReturnedAt: verified ? timestamp(formText(data, "clientReturnedAt")) : null,
      requiredSignatoryPartyIds: verified ? signatoryIds : [],
      signatures: verified ? signatoryIds.map(partyId => ({ partyId, signedAt: formText(data, `legacy-signed-${partyId}`) })) : [],
      authorisedServices: verified ? data.getAll("service").filter((value): value is string => typeof value === "string") : [],
      authorityStartsOn: verified ? formText(data, "authorityStartsOn") : null,
      authorityEndsOn: verified ? formText(data, "authorityEndsOn") : null,
      currentAuthorityConfirmedAt: verified ? timestamp(formText(data, "currentAuthorityConfirmedAt")) : null,
      currentAuthorityEvidenceDocumentId: evidence?.id ?? null,
      expectedCurrentAuthorityEvidenceVersion: evidence?.revision ?? null,
      expectedCurrentAuthorityEvidenceDigest: evidence?.digest ?? null,
      decisionReason: formText(data, "decisionReason").trim(), classificationDeclaration: classificationReview,
      currentAuthorityDeclaration: verified ? currentAuthorityReview : null,
    };
    const request = preparePendingCreate(pending.current, "mandate.legacy.classify", input, () => input);
    pending.current = request;
    setBusy(true);
    setFeedback(undefined);
    try {
      const record = await client.mutate("mandate.legacy.classify", request.input, request.key);
      pending.current = undefined;
      onClassified(record);
      form.reset();
      setFeedback({ message: "Legacy agreement classified." });
    } catch (error) {
      setFeedback({ message: errorMessage(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  return <details className="property-composer" onToggle={event => {
    if (event.currentTarget.open && !loaded) load().catch(() => undefined);
  }}>
    <summary>Review a legacy agreement</summary>
    {feedback ? <Status message={feedback.message} error={feedback.error === true} /> : null}
    <p>Classify an agreement from the previous system. Historic instructions, rent receipts, filenames and signature dates do not prove current authority.</p>
    <details><summary>Attach reviewed legacy agreement</summary>
      <form onSubmit={(event: SubmitEvent<HTMLFormElement>) => { event.preventDefault(); attach(event.currentTarget, "legacy_agreement").catch(() => undefined); }}>
        <fieldset disabled={busy}>
          <label>Legacy agreement PDF<input name="agreement" type="file" accept=".pdf,application/pdf" required /></label>
          <label><input type="checkbox" required />{documentReview}</label>
          <button type="submit">Attach legacy agreement</button>
        </fieldset>
      </form>
    </details>
    <details><summary>Attach current client authority evidence</summary>
      <form onSubmit={(event: SubmitEvent<HTMLFormElement>) => { event.preventDefault(); attach(event.currentTarget, "legacy_current_authority_evidence").catch(() => undefined); }}>
        <fieldset disabled={busy}>
          <p>Use separate, dated client evidence confirming that the old agreement’s parties, services, fees and authority remain current.</p>
          <label>Current authority evidence PDF<input name="agreement" type="file" accept=".pdf,application/pdf" required /></label>
          <label><input type="checkbox" required />{documentReview}</label>
          <button type="submit">Attach current evidence</button>
        </fieldset>
      </form>
    </details>
    {agreements.length ? <form onSubmit={(event: SubmitEvent<HTMLFormElement>) => { event.preventDefault(); classify(event.currentTarget).catch(() => undefined); }}>
      <fieldset disabled={busy}>
        <label>Reviewed legacy agreement<select name="legacyAgreement" required defaultValue=""><option value="">Choose the exact agreement</option>
          {agreements.map(document => <option key={document.id} value={document.id}>{document.filename} · revision {String(document.revision)}</option>)}
        </select></label>
        <label>Migration classification<select name="classification" value={classification}
          onChange={event => { setClassification(event.currentTarget.value as typeof classification); }}>
          <option value="requires_reengagement">Requires re-engagement</option><option value="historical_evidence">Historical evidence</option>
          <option value="verified_current">Verified current — evidence bounded</option>
        </select></label>
        <label>Agreement date<input type="date" name="agreementDate" /></label>
        <label>Service commencement date<input type="date" name="serviceCommencedDate" /></label>
        <label>Observed licensee signature time (Irish time)<input type="datetime-local" name="licenseeSignedAt" step="1" required /></label>
        {classification === "verified_current" ? <>
          <label>Separate current authority evidence<select name="currentAuthorityEvidence" required defaultValue=""><option value="">Choose current client evidence</option>
            {authorityEvidence.map(document => <option key={document.id} value={document.id}>{document.filename} · revision {String(document.revision)}</option>)}
          </select></label>
          <label>Original issue delivery time (Irish time)<input type="datetime-local" name="deliveredAt" step="1" required /></label>
          <label>Client return time (Irish time)<input type="datetime-local" name="clientReturnedAt" step="1" required /></label>
          <label>Current authority confirmed (Irish time)<input type="datetime-local" name="currentAuthorityConfirmedAt" step="1" required /></label>
          {signatoryIds.map((id, index) => <label key={id}>Observed signature date for {partyLabel(id, index)}
            <input type="date" name={`legacy-signed-${id}`} required />
          </label>)}
          <fieldset><legend>Authority granted by this agreement</legend>
            {servicesByAppointment[appointmentType].map(service => <label key={service}><input type="checkbox" name="service" value={service} />{humanise(service)}</label>)}
            <label>Authority starts on<input type="date" name="authorityStartsOn" required /></label>
            <label>Authority ends on<input type="date" name="authorityEndsOn" required /></label>
          </fieldset>
          <p>Verified-current authority ends on the exact evidenced date below. Prepare a new engagement letter before that date.</p>
          <label><input type="checkbox" required />{currentAuthorityReview}</label>
        </> : null}
        <label>Review decision and evidence<textarea name="decisionReason" rows={3} minLength={12} maxLength={2000} required /></label>
        <label><input type="checkbox" required />{classificationReview}</label>
        <button type="submit" disabled={classification === "verified_current" && !authorityEvidence.length}>Record migration classification</button>
      </fieldset>
    </form> : <p>Attach and review the exact old agreement before classifying it.</p>}
  </details>;
}
