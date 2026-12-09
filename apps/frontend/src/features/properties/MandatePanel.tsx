import { useEffect, useId, useRef, useState, type SubmitEvent, type ReactNode } from "react";
import type { JsonRecord, PropertyClient, PropertyInstruction } from "../../adapters/property-client.js";
import { encodeSignedReport } from "../../adapters/property-register-client.js";
import { sha256Hex } from "../../shared/crypto.js";
import { openDocumentPreview } from "../../shared/document-preview.js";
import { errorMessage, formText, idempotencyKey, jsonRecord, Status } from "./internal.js";
import { humanise } from "./model.js";
import { preparePendingCreate, type PendingCreate } from "./pending-create.js";
import { dublinDateTimeIso, formatDublinInstant } from "./viewing-workflow.js";
import { LegacyMandateReview } from "./LegacyMandateReview.js";
import { ExternalSigningAuditForm, type ExternalAuditDocument, type ExternalSigningAuditEvidence } from "./ExternalSigningAuditForm.js";
import { fixedAgencyFeeFieldValues, fixedAgencyFeeInput, fixedAgencyFeeReviewDeclaration, MandateFeeAuthorityFields,
  type FixedAgencyFeeAuthority } from "./MandateFeeAuthorityFields.js";
import { MandateAuthorityFields } from "./MandateAuthorityFields.js";

const verifySignatures = "I verified that every required signatory signed a copy of the exact issued mandate document.";
const confirmLapse = "I confirmed that no signed copy was received by the recorded return deadline.";
const digestPattern = "[0-9a-f]{64}|[A-Za-z0-9_\\-]{43}";
const templateApproval = "I confirm this agency may use this template and its legal text, options, appendices and field inventory have been reviewed for this mandate type.";
const generationReview = "I reviewed every populated field and unresolved option; this generated PDF remains a draft until signed by the licensee.";
const issueCopyReview = "I verified that this fixed PDF was signed by the licensee and matches the generated draft terms, selected options and appendices.";
const deliveryDeclaration = "I verified that the evidence records delivery of the exact licensee-signed issue copy.";
const returnReviewDeclaration = "I compared the returned copy with the delivered agreement, including the fee, all pages, selected options and appendices.";

interface MandateTemplate {
  readonly documentId: string;
  readonly documentRevision: number;
  readonly documentDigest: string;
  readonly templateId: string;
  readonly templateVersion: number;
  readonly effectiveDate: string;
  readonly appointmentType: string;
  readonly agencyArrangement: string;
  readonly fieldInventory: readonly string[];
}

interface OfficialMandateForm {
  readonly id: "B1" | "B2" | "C1";
  readonly sourceUrl: string;
}

interface IssueProvenance {
  readonly templateId: string;
  readonly templateVersion: number;
  readonly templateDigest: string;
  readonly inputSnapshotDigest: string;
  readonly authorisedServices: readonly string[];
  readonly authorityStartsOn: string;
  readonly authorityEndsOn: string | null;
  readonly fixedAgencyFeeAuthority: FixedAgencyFeeAuthority | null;
}

interface AgreementDocument {
  readonly id: string;
  readonly filename: string;
  readonly revision: number;
  readonly digest: string;
  readonly contentType: string;
  readonly ownerKind: string;
  readonly ownerId: string;
  readonly source: string;
  readonly sourceReference?: string | null;
  readonly verificationStatus: string;
  readonly accessLevel: string;
}

interface IssuedDelivery {
  readonly document: { readonly id: string; readonly version: number; readonly digest: string };
  readonly deliveredAt: string;
  readonly method: string;
}

interface MandateReturnReview {
  readonly signedDocument: { readonly id: string; readonly version: number; readonly digest: string };
  readonly signedCopyReceivedAt: string;
  readonly signatures: readonly { readonly partyId: string; readonly signedAt: string }[];
  readonly outcome: "accepted" | "rejected";
  readonly reasons: readonly string[];
  readonly signingMethod?: "wet" | "external_electronic";
  readonly externalSigningAudit?: ExternalSigningAuditEvidence | null;
}
interface Mandate {
  readonly id: string;
  readonly revision: number;
  readonly signatureReturnRecordOverdue: boolean;
  readonly data: {
    readonly instructionId: string | null;
    readonly instructionRevision: number | null;
    readonly status: "issued" | "executed" | "lapsed";
    readonly issuedAt: string;
    readonly issueDueDate: string;
    readonly returnDueDate: string;
    readonly requiredSignatoryPartyIds: readonly string[];
    readonly issuedDocument: { readonly id: string; readonly version: number; readonly digest: string };
    readonly signedDocument: { readonly id: string } | null;
    readonly signedCopyReceivedAt: string | null;
    readonly deliveryEvidence?: IssuedDelivery | null;
    readonly legacyReview?: {
      readonly classification: "verified_current" | "historical_evidence" | "requires_reengagement";
      readonly licenseeSignedAt: string;
      readonly deliveredAt: string | null;
      readonly clientReturnedAt: string | null;
      readonly issuedAfterRecordedDeadline: boolean;
      readonly returnedAfterRecordedDeadline: boolean | null;
      readonly reviewValidUntil: string | null;
      readonly decisionReason: string;
    } | null;
    readonly returnReviews?: readonly MandateReturnReview[];
  };
}

interface AgreementOwner {
  readonly ownerKind: "instruction" | "person";
  readonly ownerId: string;
}

interface MandateSubject extends AgreementOwner {
  readonly instructionRevision: number | null;
  readonly appointmentType: "seller" | "landlord" | "purchasing_client";
  readonly arrangement: unknown;
  readonly clientPartyIds: readonly string[];
}

function usableAgreement(document: AgreementDocument, owner: AgreementOwner): boolean {
  return document.ownerKind === owner.ownerKind && document.ownerId === owner.ownerId
    && document.contentType === "application/pdf" && document.accessLevel === "restricted"
    && (document.verificationStatus === "reviewed" || document.verificationStatus === "verified");
}

function signedReference(record: Mandate): string {
  const { id, version, digest } = record.data.issuedDocument;
  return `mandate:${record.id}:issued:${id}:${String(version)}:${digest}`;
}

function matchesDelivery(document: AgreementDocument, issued: AgreementDocument, owner: AgreementOwner): boolean {
  return usableAgreement(document, owner) && document.source === "mandate_delivery_evidence"
    && document.sourceReference === `mandate-delivery:issued:${issued.id}:${String(issued.revision)}:${issued.digest}`;
}

function dublinTimestamp(value: string): string {
  if (value.length === 16) return dublinDateTimeIso(value);
  const precise = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}):([0-5]\d)$/u.exec(value);
  if (!precise?.[1] || !precise[2]) throw new RangeError("Choose a valid Dublin date and time.");
  return new Date(Date.parse(dublinDateTimeIso(precise[1])) + Number(precise[2]) * 1000).toISOString();
}

function partyIds(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
}

function authorityInput(data: FormData) {
  const authorisedServices = partyIds(data.getAll("service"));
  if (!authorisedServices.length) throw new Error("Select at least one authorised service.");
  return {
    authorisedServices, authorityStartsOn: formText(data, "authorityStartsOn"),
    authorityEndsOn: formText(data, "authorityEndsOn") || null,
  };
}

function AgreementSelect({ label, documents, selected, onSelect }: {
  readonly label: string;
  readonly documents: readonly AgreementDocument[];
  readonly selected?: string;
  readonly onSelect?: (id: string) => void;
}) {
  const id = useId();
  return <div>
    <label htmlFor={id}>{label}</label>
    <select id={id} name="documentId" required {...selected === undefined ? { defaultValue: "" } : { value: selected }}
      onChange={event => { onSelect?.(event.currentTarget.value); }}>
      <option value="">Choose an attached PDF</option>
      {documents.map(document => <option key={document.id} value={document.id}>
        {document.filename} · revision {String(document.revision)}
      </option>)}
    </select>
  </div>;
}

interface MandatePanelAccess {
  readonly client: Pick<PropertyClient, "mutate" | "resolveParties">;
  readonly readOnly: boolean;
  readonly canAttach: boolean;
}

export function MandatePanel({ instruction, ...access }: MandatePanelAccess & { readonly instruction: PropertyInstruction }) {
  return <EngagementLetterPanel {...access} subject={{
    ownerKind: "instruction", ownerId: instruction.id, instructionRevision: instruction.revision,
    appointmentType: instruction.serviceType === "sale" ? "seller" : "landlord", arrangement: instruction.data["agencyArrangement"],
    clientPartyIds: partyIds(instruction.data["clientPartyIds"]),
  }} />;
}

export function PurchasingClientMandatePanel({ partyId, arrangement, ...access }: MandatePanelAccess & {
  readonly partyId: string;
  readonly arrangement: "sole" | "joint" | "multiple";
}) {
  return <EngagementLetterPanel {...access} subject={{
    ownerKind: "person", ownerId: partyId, instructionRevision: null, appointmentType: "purchasing_client", arrangement,
    clientPartyIds: [partyId],
  }} />;
}

function EngagementLetterPanel({ client, subject, readOnly, canAttach }: MandatePanelAccess & { readonly subject: MandateSubject }) {
  const [opened, setOpened] = useState(false);
  const [records, setRecords] = useState<readonly Mandate[]>();
  const [documents, setDocuments] = useState<readonly AgreementDocument[]>([]);
  const [nextMandate, setNextMandate] = useState<string>();
  const [nextDocument, setNextDocument] = useState<string>();
  const [labels, setLabels] = useState<ReadonlyMap<string, string>>(new Map());
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ readonly message: string; readonly error?: boolean }>();
  const [templates, setTemplates] = useState<readonly MandateTemplate[]>();
  const [templateInventory, setTemplateInventory] = useState<readonly string[]>([]);
  const [officialForm, setOfficialForm] = useState<OfficialMandateForm | null>(null);
  const [templateId, setTemplateId] = useState("");
  const [draftId, setDraftId] = useState("");
  const [issuedId, setIssuedId] = useState("");
  const [issuedProvenance, setIssuedProvenance] = useState<ReadonlyMap<string, IssueProvenance | null>>(new Map());
  const [deliveryDocuments, setDeliveryDocuments] = useState<ReadonlyMap<string, readonly AgreementDocument[]>>(new Map());
  const [externalSigningAudits, setExternalSigningAudits] = useState<ReadonlyMap<string, readonly ExternalAuditDocument[]>>(new Map());
  const [deliveryId, setDeliveryId] = useState("");
  const active = useRef(false);
  const saving = useRef(false);
  const loadingRef = useRef(false);
  const openedRef = useRef(false);
  const pending = useRef<PendingCreate | undefined>(undefined);
  const pendingDraft = useRef<PendingCreate | undefined>(undefined);
  const attachmentRequest = useRef<{ readonly intent: string; readonly key: string } | undefined>(undefined);
  const { appointmentType, arrangement, ownerKind, ownerId, instructionRevision } = subject;
  const signatoryIds = [...new Set(subject.clientPartyIds)];
  const issueSubject = ownerKind === "instruction" ? { instructionId: ownerId, expectedInstructionRevision: instructionRevision }
    : { clientPartyIds: subject.clientPartyIds };

  const isMounted = () => active.current;

  function isSubjectMandate(record: unknown): boolean {
    const data = jsonRecord(jsonRecord(record)["data"]);
    return ownerKind === "instruction" ? data["instructionId"] === ownerId
      : data["instructionId"] === null && data["appointmentType"] === appointmentType && partyIds(data["clientPartyIds"]).includes(ownerId);
  }

  async function load(kind: "both" | "mandates" | "documents" = "both", cursor?: string) {
    if (loadingRef.current || saving.current) return;
    loadingRef.current = true;
    setLoading(true);
    setFeedback(undefined);
    try {
      const [mandates, agreements] = await Promise.all([
        kind === "documents" ? undefined : client.mutate<{ records: readonly Mandate[]; next?: string }>(
          "mandate.list", { ...(ownerKind === "instruction" ? { instructionId: ownerId } : { clientPartyId: ownerId, appointmentType }), ...(cursor ? { after: cursor } : {}) },
        ),
        kind === "mandates" ? undefined : client.mutate<{ documents: readonly AgreementDocument[]; nextCursor?: string }>(
          "document.search", { ownerKind, ownerId, classification: "agreement", ...(cursor ? { cursor } : {}) },
        ),
      ]);
      if (!isMounted()) return;
      if (mandates) {
        if (!Array.isArray(mandates.records) || mandates.records.some(record => ownerKind === "instruction" ? !isSubjectMandate(record)
          : !partyIds(jsonRecord(jsonRecord(record)["data"])["clientPartyIds"]).includes(ownerId))) {
          throw new Error("The CRM returned engagement letters for a different record.");
        }
        const scoped = (mandates.records as readonly Mandate[]).filter(isSubjectMandate);
        setRecords(current => cursor ? [...(current ?? []), ...scoped] : scoped);
        setNextMandate(mandates.next ?? undefined);
        const externalRecords = scoped.filter(record => record.data.deliveryEvidence?.method === "external_esign");
        const auditLookups = await Promise.all(externalRecords.map(async record => {
          const result = await client.mutate<{
            document: { id: string; version: number; digest: string; ownerKind: string; ownerId: string };
            externalSigningAuditDocuments?: readonly ExternalAuditDocument[];
          }>("mandate.issued_document.get", { documentId: record.data.issuedDocument.id });
          if (result.document.id !== record.data.issuedDocument.id || result.document.version !== record.data.issuedDocument.version
            || result.document.digest !== record.data.issuedDocument.digest || result.document.ownerKind !== ownerKind
            || result.document.ownerId !== ownerId) {
            throw new Error("The external-signing evidence belongs to a different engagement letter.");
          }
          const audits = (result.externalSigningAuditDocuments ?? []).filter(document => document.ownerKind === ownerKind
            && document.ownerId === ownerId && document.contentType === "application/pdf"
            && document.source === "mandate_external_signing_audit" && document.accessLevel === "restricted"
            && document.auditEvidence.mandateId === record.id
            && document.auditEvidence.issuedDocument.id === record.data.issuedDocument.id
            && document.auditEvidence.issuedDocument.version === record.data.issuedDocument.version
            && document.auditEvidence.issuedDocument.digest === record.data.issuedDocument.digest
            && (document.verificationStatus === "reviewed" || document.verificationStatus === "verified"));
          return [record.id, audits] as const;
        }));
        if (isMounted() && auditLookups.length) {
          setExternalSigningAudits(current => new Map([...current, ...auditLookups]));
        }
      }
      if (agreements) {
        const pdfs = agreements.documents.filter(document => usableAgreement(document, subject));
        setDocuments(current => cursor ? [...new Map([...current, ...pdfs].map(document => [document.id, document])).values()] : pdfs);
        setNextDocument(agreements.nextCursor ?? undefined);
      }
    } catch (error) {
      if (isMounted()) setFeedback({ message: errorMessage(error), error: true });
    } finally {
      loadingRef.current = false;
      if (isMounted()) setLoading(false);
    }
  }

  async function loadTemplates() {
    if (loadingRef.current || saving.current) return;
    loadingRef.current = true;
    setLoading(true);
    setFeedback(undefined);
    try {
      const { templates: available, fieldInventory, officialForm: form } = await client.mutate<{
        templates: readonly MandateTemplate[];
        fieldInventory?: readonly string[] | null;
        officialForm?: OfficialMandateForm | null;
      }>("mandate.template.list", {
        appointmentType, agencyArrangement: arrangement,
      });
      if (isMounted()) {
        setTemplates(available);
        setTemplateInventory(fieldInventory ?? available[0]?.fieldInventory ?? []);
        setOfficialForm(form ?? null);
      }
    } catch (error) {
      if (isMounted()) setFeedback({ message: errorMessage(error), error: true });
    } finally {
      loadingRef.current = false;
      if (isMounted()) setLoading(false);
    }
  }

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  function open() {
    if (openedRef.current) return;
    openedRef.current = true;
    setOpened(true);
    load().catch(() => undefined);
    client.resolveParties(signatoryIds).then(parties => {
      if (isMounted()) setLabels(new Map(parties.map(party => [party.id, party.name])));
    }).catch(() => undefined);
  }

  async function save(form: HTMLFormElement, operation: string, input: JsonRecord, message: string) {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setFeedback(undefined);
    const request = preparePendingCreate(pending.current, operation, input, () => input);
    pending.current = request;
    try {
      let record: Mandate;
      if (operation === "mandate.return.review") {
        const result = await client.mutate<{ mandate: Mandate; review: MandateReturnReview }>(operation, request.input, request.key);
        record = result.mandate;
        message = result.review.outcome === "accepted" ? "Returned copy accepted for verification." : "Returned copy rejected. The review was recorded.";
      } else {
        record = await client.mutate<Mandate>(operation, request.input, request.key);
      }
      if (!isSubjectMandate(record)) throw new Error("The CRM returned an engagement letter for a different record.");
      pending.current = undefined;
      if (!isMounted()) return;
      setRecords(current => current?.some(item => item.id === record.id)
        ? current.map(item => item.id === record.id ? record : item)
        : [record, ...(current ?? [])]);
      form.reset();
      if (operation === "mandate.issue") setIssuedId("");
      setFeedback({ message });
    } catch (error) {
      if (isMounted()) setFeedback({ message: errorMessage(error), error: true });
    } finally {
      saving.current = false;
      if (isMounted()) setBusy(false);
    }
  }

  function submit(event: SubmitEvent<HTMLFormElement>, operation: string, createInput: (data: FormData) => JsonRecord, message: string) {
    event.preventDefault();
    if (loadingRef.current || saving.current) return;
    const form = event.currentTarget;
    try {
      save(form, operation, createInput(new FormData(form)), message).catch(() => undefined);
    } catch (error) {
      setFeedback({ message: errorMessage(error), error: true });
    }
  }

  async function uploadPdf<T>(operation: string, input: JsonRecord, file: File): Promise<T> {
    if (await file.slice(0, 5).text() !== "%PDF-") throw new Error("Choose a valid agreement PDF.");
    const digest = await sha256Hex(await file.arrayBuffer());
    const contentBase64 = await encodeSignedReport(file);
    if (!isMounted()) throw new DOMException("The engagement letter panel closed.", "AbortError");
    const intent = JSON.stringify([operation, input, file.name, digest]);
    const existing = attachmentRequest.current;
    const key = existing?.intent === intent ? existing.key : idempotencyKey("mandate-attachment");
    attachmentRequest.current = { intent, key };
    return client.mutate<T>(operation, { ...input, filename: file.name, contentBase64 }, key);
  }

  async function savePreparation(form: HTMLFormElement, work: (data: FormData) => Promise<void>, message: string) {
    if (!canAttach || readOnly || loadingRef.current || saving.current) return;
    saving.current = true;
    setBusy(true);
    setFeedback(undefined);
    try {
      await work(new FormData(form));
      if (!isMounted()) return;
      form.reset();
      setFeedback({ message });
    } catch (error) {
      if (isMounted()) setFeedback({ message: errorMessage(error), error: true });
    } finally {
      saving.current = false;
      if (isMounted()) setBusy(false);
    }
  }

  function preparation(event: SubmitEvent<HTMLFormElement>, work: (data: FormData) => Promise<void>, message: string) {
    event.preventDefault();
    savePreparation(event.currentTarget, work, message).catch(() => undefined);
  }

  function preparationFile(data: FormData): File {
    const file = data.get("agreement");
    if (!(file instanceof File) || !file.size || file.size > 20 * 1024 * 1024 || !/\.pdf$/iu.test(file.name)) {
      throw new Error("Choose an agreement PDF up to 20 MB.");
    }
    return file;
  }

  async function registerTemplate(data: FormData) {
    if (!officialForm) throw new Error("Refresh templates to load the required PSRA form reference.");
    const { template } = await uploadPdf<{ template: MandateTemplate }>("mandate.template.upload", {
      templateId: formText(data, "templateId").trim(), templateVersion: Number(formText(data, "templateVersion")),
      effectiveDate: formText(data, "effectiveDate"), appointmentType, agencyArrangement: arrangement,
      sourceUrl: officialForm.sourceUrl, legalReviewReference: formText(data, "legalReviewReference").trim(),
      approvalDeclaration: templateApproval,
    }, preparationFile(data));
    attachmentRequest.current = undefined;
    if (!isMounted()) return;
    setTemplates(current => [template, ...(current ?? []).filter(item => item.documentId !== template.documentId)]);
    setTemplateId(template.documentId);
  }

  function addPreparedDocument(document: AgreementDocument, source: string) {
    if (!usableAgreement(document, subject) || document.source !== source) {
      throw new Error("The CRM returned an agreement PDF for a different record.");
    }
    setDocuments(current => [document, ...current.filter(item => item.id !== document.id)]);
  }

  async function generateDraft(data: FormData, template: MandateTemplate) {
    const fields = Object.fromEntries(template.fieldInventory.map(name => [name, formText(data, name).trim()]));
    const feeEvidence = fixedAgencyFeeInput(data, appointmentType);
    if (feeEvidence.fixedAgencyFeeAuthority) Object.assign(fields, fixedAgencyFeeFieldValues(feeEvidence.fixedAgencyFeeAuthority));
    if (Object.values(fields).some(value => !value)) throw new Error("Enter a reviewed value for each template field.");
    const input = {
      appointmentType, ...issueSubject, ...(ownerKind === "person" ? { ownerPartyId: ownerId, agencyArrangement: arrangement } : {}),
      ...authorityInput(data),
      ...feeEvidence,
      templateDocumentId: template.documentId, expectedTemplateDocumentVersion: template.documentRevision,
      expectedTemplateDocumentDigest: template.documentDigest, filename: formText(data, "filename").trim(), fields,
      generationDeclaration: generationReview,
    };
    const operation = "mandate.document.generate";
    const request = preparePendingCreate(pendingDraft.current, operation, input, () => input);
    pendingDraft.current = request;
    const { document } = await client.mutate<{ document: AgreementDocument }>(operation, request.input, request.key);
    pendingDraft.current = undefined;
    if (!isMounted()) return;
    addPreparedDocument(document, "mandate_generated_draft");
    setDraftId(document.id);
  }

  async function attachPreparedIssue(data: FormData, draft: AgreementDocument) {
    const { document, templateId: reference, templateVersion, templateDigest, inputSnapshotDigest,
      authorisedServices, authorityStartsOn, authorityEndsOn, fixedAgencyFeeAuthority } = await uploadPdf<{ document: AgreementDocument } & IssueProvenance>("mandate.issued_document.upload", {
      generatedDraftDocumentId: draft.id, expectedGeneratedDraftVersion: draft.revision,
      expectedGeneratedDraftDigest: draft.digest, reviewDeclaration: issueCopyReview,
    }, preparationFile(data));
    attachmentRequest.current = undefined;
    if (!isMounted()) return;
    addPreparedDocument(document, "mandate_issued_pdf");
    setIssuedProvenance(current => new Map(current).set(document.id, {
      templateId: reference, templateVersion, templateDigest, inputSnapshotDigest, authorisedServices, authorityStartsOn, authorityEndsOn,
      fixedAgencyFeeAuthority,
    }));
    setIssuedId(document.id);
  }

  async function selectIssueCopy(id: string) {
    setIssuedId(id);
    setDeliveryId("");
    const selected = documents.find(document => document.id === id);
    if (!selected?.sourceReference || issuedProvenance.has(id) || loadingRef.current || saving.current) return;
    loadingRef.current = true;
    setLoading(true);
    setFeedback(undefined);
    try {
      const { document, provenance, deliveryDocuments: deliveries } = await client.mutate<{
        document: { id: string; version: number; digest: string; ownerKind: string; ownerId: string };
        provenance: IssueProvenance | null;
        deliveryDocuments?: readonly AgreementDocument[];
      }>("mandate.issued_document.get", { documentId: id });
      if (document.id !== selected.id || document.version !== selected.revision || document.digest !== selected.digest
        || document.ownerKind !== ownerKind || document.ownerId !== ownerId) {
        throw new Error("This agreement PDF changed. Refresh and choose the current revision.");
      }
      if (isMounted()) {
        const values = provenance && {
          templateId: provenance.templateId, templateVersion: provenance.templateVersion,
          templateDigest: provenance.templateDigest, inputSnapshotDigest: provenance.inputSnapshotDigest,
          authorisedServices: provenance.authorisedServices, authorityStartsOn: provenance.authorityStartsOn, authorityEndsOn: provenance.authorityEndsOn,
          fixedAgencyFeeAuthority: provenance.fixedAgencyFeeAuthority,
        };
        setIssuedProvenance(current => new Map(current).set(id, values));
        if (deliveries) setDeliveryDocuments(current => new Map(current).set(id, deliveries.filter(item => matchesDelivery(item, selected, subject))));
      }
    } catch (error) {
      if (isMounted()) setFeedback({ message: errorMessage(error), error: true });
    } finally {
      loadingRef.current = false;
      if (isMounted()) setLoading(false);
    }
  }

  async function attachDelivery(data: FormData, issued: AgreementDocument) {
    const { document } = await uploadPdf<{ document: AgreementDocument }>("mandate.delivery_document.upload", {
      issuedDocumentId: issued.id, expectedIssuedDocumentVersion: issued.revision, expectedIssuedDocumentDigest: issued.digest,
    }, preparationFile(data));
    attachmentRequest.current = undefined;
    if (!isMounted()) return;
    if (!matchesDelivery(document, issued, subject)) throw new Error("The CRM returned delivery evidence for a different issue copy.");
    setDeliveryDocuments(current => new Map(current).set(issued.id,
      [document, ...(current.get(issued.id) ?? []).filter(item => item.id !== document.id)]));
    setDeliveryId(document.id);
  }

  async function attach(form: HTMLFormElement, record?: Mandate) {
    if (!canAttach || readOnly || loadingRef.current || saving.current) return;
    const data = new FormData(form);
    const file = data.get("agreement");
    if (!(file instanceof File) || !file.size || file.size > 20 * 1024 * 1024 || !/\.pdf$/iu.test(file.name)) {
      setFeedback({ message: "Choose an agreement PDF up to 20 MB.", error: true });
      return;
    }
    if (!data.has("reviewed")) return;
    saving.current = true;
    setBusy(true);
    setFeedback(undefined);
    try {
      const source = record ? "mandate_signed_copy" : "mandate_issued_pdf";
      const sourceReference = record ? signedReference(record) : null;
      const { document } = record
        ? await uploadPdf<{ document: AgreementDocument }>("mandate.signed_document.upload", {
            id: record.id, expectedRevision: record.revision, ...(ownerKind === "person" ? { ownerPartyId: ownerId } : {}),
          }, file)
        : await uploadPdf<{ document: AgreementDocument }>("document.create", {
            ownerKind, ownerId, classification: "agreement",
            source, verificationStatus: "reviewed", accessLevel: "restricted",
            contentType: "application/pdf",
          }, file);
      if (!usableAgreement(document, subject) || document.source !== source
        || (sourceReference && document.sourceReference !== sourceReference)) {
        throw new Error("The CRM returned an agreement PDF for a different record.");
      }
      attachmentRequest.current = undefined;
      if (!isMounted()) return;
      setDocuments(current => [document, ...current.filter(item => item.id !== document.id)]);
      if (!record) setIssuedId(document.id);
      form.reset();
      setFeedback({ message: record ? "Signed agreement PDF attached." : "Issued agreement PDF attached." });
    } catch (error) {
      if (isMounted()) setFeedback({ message: errorMessage(error), error: true });
    } finally {
      saving.current = false;
      if (isMounted()) setBusy(false);
    }
  }

  function selectedDocument(data: FormData) {
    const document = documents.find(item => item.id === formText(data, "documentId"));
    if (!document) throw new Error("Choose an attached agreement PDF.");
    return document;
  }

  function issueInput(data: FormData): JsonRecord {
    const issued = selectedDocument(data);
    const agreementDate = formText(data, "agreementDate") || null;
    const serviceCommencedDate = formText(data, "serviceCommencedDate") || null;
    if (!agreementDate && !serviceCommencedDate) throw new Error("Enter the agreement date, the service start date, or both.");
    const requiredSignatoryPartyIds = partyIds(data.getAll("signatory"));
    if (!requiredSignatoryPartyIds.length) throw new Error("Select at least one required signatory.");
    const prepared = issuedProvenance.get(issued.id);
    const evidence = deliveryDocuments.get(issued.id)?.find(document => document.id === formText(data, "deliveryDocument"));
    if (prepared && !evidence) throw new Error("Choose the delivery evidence for this exact issue copy.");
    return {
      appointmentType,
      ...issueSubject,
      agreementDate,
      serviceCommencedDate,
      nonWorkingDates: [],
      requiredSignatoryPartyIds,
      ...(prepared ?? {
        ...authorityInput(data),
        ...fixedAgencyFeeInput(data, appointmentType),
        templateId: formText(data, "templateId").trim(), templateVersion: Number(formText(data, "templateVersion")),
        templateDigest: formText(data, "templateDigest").trim(), inputSnapshotDigest: formText(data, "inputSnapshotDigest").trim(),
      }),
      ...(prepared ? { fixedAgencyFeeReviewDeclaration: prepared.fixedAgencyFeeAuthority ? fixedAgencyFeeReviewDeclaration : null } : {}),
      issuedDocumentId: issued.id,
      expectedIssuedDocumentVersion: issued.revision,
      expectedIssuedDocumentDigest: issued.digest,
      supersedesMandateId: formText(data, "supersedesMandateId") || null,
      ...(evidence ? { delivery: {
        documentId: evidence.id, expectedDocumentVersion: evidence.revision, expectedDocumentDigest: evidence.digest,
        deliveredAt: dublinTimestamp(formText(data, "deliveredAt")), method: formText(data, "deliveryMethod"), verificationDeclaration: deliveryDeclaration,
      } } : {}),
    };
  }

  function executionInput(record: Mandate, data: FormData): JsonRecord {
    const signed = selectedDocument(data);
    const signedCopyReceivedAt = dublinDateTimeIso(formText(data, "receivedAt"));
    return {
      id: record.id,
      expectedRevision: record.revision,
      expectedInstructionRevision: record.data.instructionRevision,
      signedDocumentId: signed.id,
      expectedSignedDocumentVersion: signed.revision,
      expectedSignedDocumentDigest: signed.digest,
      signedCopyReceivedAt,
      signatures: record.data.requiredSignatoryPartyIds.map(partyId => ({
        partyId, signedAt: formText(data, `signed-${partyId}`),
      })),
      verificationDeclaration: verifySignatures,
    };
  }

  function reviewInput(record: Mandate, data: FormData): JsonRecord {
    const signed = selectedDocument(data);
    const external = record.data.deliveryEvidence?.method === "external_esign";
    const audit = externalSigningAudits.get(record.id)?.find(document => document.id === formText(data, "externalSigningAuditDocument"));
    if (external && !audit) throw new Error("Choose the reviewed provider audit trail for this returned agreement.");
    if (audit && (audit.auditEvidence.returnedDocument.id !== signed.id
      || audit.auditEvidence.returnedDocument.version !== signed.revision
      || audit.auditEvidence.returnedDocument.digest !== signed.digest)) {
      throw new Error("Choose the provider audit trail for this exact returned agreement PDF.");
    }
    return {
      id: record.id, expectedRevision: record.revision, expectedInstructionRevision: record.data.instructionRevision,
      signedDocumentId: signed.id, expectedSignedDocumentVersion: signed.revision, expectedSignedDocumentDigest: signed.digest,
      signedCopyReceivedAt: dublinTimestamp(formText(data, "receivedAt")), observedFeeTerms: formText(data, "observedFeeTerms").trim(),
      signatures: record.data.requiredSignatoryPartyIds.flatMap(partyId => {
        const signedAt = formText(data, `signed-${partyId}`);
        return signedAt ? [{ partyId, signedAt }] : [];
      }),
      signingMethod: external ? "external_electronic" : "wet",
      externalSigningAuditDocumentId: audit?.id ?? null,
      expectedExternalSigningAuditVersion: audit?.revision ?? null,
      expectedExternalSigningAuditDigest: audit?.digest ?? null,
      reviewDeclaration: returnReviewDeclaration,
    };
  }

  function reviewedExecutionInput(record: Mandate, review: MandateReturnReview): JsonRecord {
    return {
      id: record.id, expectedRevision: record.revision, expectedInstructionRevision: record.data.instructionRevision,
      signedDocumentId: review.signedDocument.id, expectedSignedDocumentVersion: review.signedDocument.version,
      expectedSignedDocumentDigest: review.signedDocument.digest, signedCopyReceivedAt: review.signedCopyReceivedAt,
      signatures: review.signatures.map(({ partyId, signedAt }) => ({ partyId, signedAt })),
      verificationDeclaration: verifySignatures,
    };
  }

  const partyLabel = (id: string, index: number) => labels.get(id) ?? `Signatory ${String(index + 1)} · ${id}`;
  function formControls(children: ReactNode) {
    return <fieldset disabled={busy || loading}>{children}</fieldset>;
  }
  function attachmentForm(record?: Mandate) {
    const label = record ? "signed agreement" : "issued agreement";
    return <details className="property-composer">
      <summary>Attach {label} PDF</summary>
      <form onSubmit={event => {
        event.preventDefault();
        attach(event.currentTarget, record).catch(() => undefined);
      }}>
        {formControls(<>
          <label>{record ? "Signed PDF file" : "Issued PDF file"}<input name="agreement" type="file" accept=".pdf,application/pdf" required /></label>
          <label><input name="reviewed" type="checkbox" required />I reviewed this {label} PDF.</label>
          <button type="submit">Attach PDF</button>
        </>)}
      </form>
    </details>;
  }
  function returnedCopyReview(record: Mandate, signedCopies: readonly AgreementDocument[], canReview: boolean) {
    const reviews = record.data.returnReviews ?? [];
    const unreviewed = reviews.some(review => review.outcome === "accepted") ? []
      : signedCopies.filter(copy => !reviews.some(review => review.signedDocument.digest === copy.digest));
    const delivery = record.data.deliveryEvidence;
    const external = delivery?.method === "external_esign";
    const audits = externalSigningAudits.get(record.id) ?? [];
    return <>
      {reviews.length ? <ul>{reviews.map(review => {
        const document = signedCopies.find(copy => copy.id === review.signedDocument.id);
        return <li key={review.signedDocument.id}>
          {document?.filename ?? `Return document ${review.signedDocument.id}`} · {review.outcome === "accepted" ? "Accepted" : "Rejected"}
          {review.signingMethod === "external_electronic" && review.externalSigningAudit
            ? <p>{review.externalSigningAudit.providerName} · envelope {review.externalSigningAudit.providerEnvelopeReference} · staff-verified audit trail</p>
            : null}
          {review.reasons.length ? <p>{review.reasons.map(humanise).join(" · ")}</p> : null}
          {canReview && review.outcome === "accepted" && document ? <form onSubmit={event => {
            submit(event, "mandate.execute", () => reviewedExecutionInput(record, review), "Signed copy verified.");
          }}>
            {formControls(<>
              <label><input type="checkbox" required />{verifySignatures}</label>
              <button type="submit">Record verification</button>
            </>)}
          </form> : null}
        </li>;
      })}</ul> : null}
      {canReview && delivery?.method === "external_esign" && unreviewed.length ? <ExternalSigningAuditForm
        client={client} record={{ id: record.id, revision: record.revision, issuedDocument: record.data.issuedDocument,
          deliveryDocumentId: delivery.document.id, requiredSignatoryPartyIds: record.data.requiredSignatoryPartyIds }}
        owner={{ kind: ownerKind, id: ownerId }} returnedDocuments={unreviewed} labels={labels}
        onAttached={document => {
          setExternalSigningAudits(current => new Map(current).set(record.id,
            [document, ...(current.get(record.id) ?? []).filter(item => item.id !== document.id)]));
        }} /> : null}
      {canReview && unreviewed.length ? <details className="property-composer">
        <summary>Review returned agreement</summary>
        <form onSubmit={event => {
          submit(event, "mandate.return.review", data => reviewInput(record, data), "Return review recorded.");
        }}>
          {formControls(<>
            <p>Compare the copy against the delivered agreement. Enter the fee exactly as shown in the returned PDF.</p>
            <AgreementSelect label="Returned agreement PDF" documents={unreviewed} />
            {external ? <>
              <label>Provider audit trail<select name="externalSigningAuditDocument" required defaultValue="">
                <option value="">Choose the audit for this returned PDF</option>
                {audits.map(audit => <option key={audit.id} value={audit.id}>
                  {audit.filename} · {audit.auditEvidence.providerName} · {audit.auditEvidence.providerEnvelopeReference}
                </option>)}
              </select></label>
              {!audits.length ? <p>Attach the provider audit trail before recording the return review.</p> : null}
            </> : null}
            <button type="button" className="secondary" onClick={() => {
              openDocumentPreview({ source: { owner: "crm", documentId: record.data.issuedDocument.id }, contentType: "application/pdf" });
            }}>Open delivered agreement</button>
            <button type="button" className="secondary" onClick={event => {
              const form = event.currentTarget.form;
              if (!form) return;
              try {
                const document = selectedDocument(new FormData(form));
                openDocumentPreview({ source: { owner: "crm", documentId: document.id }, filename: document.filename, contentType: document.contentType });
              } catch (error) {
                setFeedback({ message: errorMessage(error), error: true });
              }
            }}>Open returned agreement</button>
            <label>Fee terms on returned copy<textarea name="observedFeeTerms" rows={2} maxLength={5000} required /></label>
            <label>Signed copy received (Irish time)<input type="datetime-local" name="receivedAt" step="1" required /></label>
            <p>Leave the date blank for any required person who did not sign.</p>
            {record.data.requiredSignatoryPartyIds.map((id, index) => <label key={id}>Signature date for {partyLabel(id, index)}
              <input type="date" name={`signed-${id}`} />
            </label>)}
            <label><input type="checkbox" required />{returnReviewDeclaration}</label>
            <button type="submit">Record return review</button>
          </>)}
        </form>
      </details> : null}
    </>;
  }

  const issuedCopies = documents.filter(document => document.source === "mandate_issued_pdf"
    && !records?.some(record => record.data.issuedDocument.id === document.id));
  const generatedCopies = documents.filter(document => document.source === "mandate_generated_draft");
  const selectedTemplate = templates?.find(template => template.documentId === templateId);
  const selectedDraft = generatedCopies.find(document => document.id === draftId);
  const provenance = issuedProvenance.get(issuedId);
  const selectedIssue = issuedCopies.find(document => document.id === issuedId);
  const deliveries = deliveryDocuments.get(issuedId) ?? [];
  const needsProvenance = Boolean(issuedCopies.find(document => document.id === issuedId)?.sourceReference) && !issuedProvenance.has(issuedId);
  const arrangementKnown = arrangement === "sole" || arrangement === "joint" || arrangement === "multiple";

  return <details className="property-composer" onToggle={event => {
    if (event.currentTarget.open && !opened) open();
  }}>
    <summary>Engagement letters</summary>
    {opened ? <>
      {feedback ? <Status message={feedback.message} error={feedback.error === true} /> : null}
      {loading ? <Status message="Loading engagement letters…" /> : null}
      <button type="button" className="secondary" disabled={busy || loading} onClick={() => { load().catch(() => undefined); }}>Refresh</button>
      {records?.length === 0 ? <p>No engagement letters recorded for this {ownerKind === "person" ? "purchasing client" : "instruction"}.</p> : null}
      {records?.map(record => {
        const { data } = record;
        const currentInstruction = instructionRevision === data.instructionRevision;
        const signedCopies = documents.filter(document => document.source === "mandate_signed_copy"
          && document.sourceReference === signedReference(record)
          && document.id !== data.issuedDocument.id && document.digest !== data.issuedDocument.digest);
        const status = data.legacyReview?.classification === "verified_current"
          ? `Legacy agreement · verified current to ${data.legacyReview.reviewValidUntil ?? "review expiry"}`
          : data.legacyReview?.classification === "historical_evidence" ? "Legacy agreement · historical evidence"
            : data.legacyReview?.classification === "requires_reengagement" ? "Re-engagement required"
              : data.status === "executed" ? "Signed and verified" : data.status === "lapsed" ? "Lapsed"
          : record.signatureReturnRecordOverdue ? "Return overdue" : "Awaiting signed copy";
        return <section key={record.id} className="property-panel">
          <h3>{status}</h3>
          <dl className="property-facts">
            <div><dt>Issue recorded</dt><dd>{formatDublinInstant(data.issuedAt)}</dd></div>
            <div><dt>Recorded issue deadline</dt><dd><time dateTime={data.issueDueDate}>{data.issueDueDate}</time></dd></div>
            <div><dt>Recorded return deadline</dt><dd><time dateTime={data.returnDueDate}>{data.returnDueDate}</time></dd></div>
            {data.deliveryEvidence ? <div><dt>Delivered</dt><dd>{formatDublinInstant(data.deliveryEvidence.deliveredAt)} · {humanise(data.deliveryEvidence.method)}</dd></div> : null}
            {data.signedCopyReceivedAt ? <div><dt>Signed copy received</dt><dd>{formatDublinInstant(data.signedCopyReceivedAt)}</dd></div> : null}
            {data.legacyReview ? <>
              <div><dt>Migration decision</dt><dd>{humanise(data.legacyReview.classification)}</dd></div>
              <div><dt>Licensee signature observed</dt><dd>{formatDublinInstant(data.legacyReview.licenseeSignedAt)}</dd></div>
              <div><dt>Issue clock</dt><dd>{data.legacyReview.issuedAfterRecordedDeadline ? "Recorded late" : "Within recorded deadline"}</dd></div>
              <div><dt>Return clock</dt><dd>{data.legacyReview.returnedAfterRecordedDeadline === null ? "No return event evidenced"
                : data.legacyReview.returnedAfterRecordedDeadline ? "Recorded late" : "Within recorded deadline"}</dd></div>
            </> : null}
          </dl>
          {data.legacyReview ? <p>{data.legacyReview.decisionReason}</p> : null}
          {!readOnly && data.status === "issued" ? <>
            {currentInstruction && canAttach ? attachmentForm(record) : null}
            {currentInstruction && signedCopies.length > 0 && !data.deliveryEvidence ? <details className="property-composer">
              <summary>Verify signed copy</summary>
              <form onSubmit={event => { submit(event, "mandate.execute", form => executionInput(record, form), "Signed copy verified."); }}>
                {formControls(<>
                  <AgreementSelect label="Signed agreement PDF" documents={signedCopies} />
                  <label>Signed copy received (Irish time)<input type="datetime-local" name="receivedAt" required /></label>
                  {data.requiredSignatoryPartyIds.map((id, index) => <label key={id}>Signature date for {partyLabel(id, index)}
                    <input type="date" name={`signed-${id}`} required />
                  </label>)}
                  <label><input type="checkbox" required />{verifySignatures}</label>
                  <button type="submit">Record verification</button>
                </>)}
              </form>
            </details> : null}
            {!currentInstruction || !signedCopies.length ? <p>{currentInstruction
              ? canAttach ? "Attach the signed agreement PDF to verify the signatures." : "Ask an agency owner or administrator to attach the signed agreement PDF."
              : "The instruction revision has changed since this letter was issued."}</p> : null}
            {record.signatureReturnRecordOverdue ? <details className="property-composer">
              <summary>Record lapse</summary>
              <form onSubmit={event => { submit(event, "mandate.lapse", () => ({
                id: record.id, expectedRevision: record.revision, confirmationDeclaration: confirmLapse,
              }), "Lapse recorded."); }}>
                {formControls(<>
                  <label><input type="checkbox" required />{confirmLapse}</label>
                  <button type="submit">Confirm lapse</button>
                </>)}
              </form>
            </details> : null}
          </> : null}
          {data.deliveryEvidence ? returnedCopyReview(record, signedCopies, canAttach && !readOnly && data.status === "issued" && currentInstruction) : null}
        </section>;
      })}
      {nextMandate ? <button type="button" className="secondary" disabled={busy || loading}
        onClick={() => { load("mandates", nextMandate).catch(() => undefined); }}>Load more engagement letters</button> : null}
      {nextDocument ? <button type="button" className="secondary" disabled={busy || loading}
        onClick={() => { load("documents", nextDocument).catch(() => undefined); }}>Load more agreement PDFs</button> : null}
      {records?.length === 0 && !readOnly && canAttach ? <LegacyMandateReview client={client} subject={subject} labels={labels}
        onClassified={value => {
          const record = value as Mandate;
          if (!isSubjectMandate(record)) throw new Error("The CRM returned a legacy classification for a different record.");
          setRecords([record]);
        }} /> : null}
      {records && !readOnly && canAttach && arrangementKnown ? <details className="property-composer" onToggle={event => {
        if (event.currentTarget.open && templates === undefined) loadTemplates().catch(() => undefined);
      }}>
        <summary>Prepare engagement letter</summary>
        <p>{humanise(appointmentType)} engagement · {humanise(arrangement)} agency</p>
        <button type="button" className="secondary" disabled={busy || loading} onClick={() => { loadTemplates().catch(() => undefined); }}>Refresh templates</button>
        <details>
          <summary>Register an agency-reviewed PDF template</summary>
          {templateInventory.length ? <details>
            <summary>Required PDF field names</summary>
            <ul>{templateInventory.map(name => <li key={name}><code>{name}</code></li>)}</ul>
          </details> : null}
          <form onSubmit={event => { preparation(event, registerTemplate, "Reviewed template registered."); }}>
            {formControls(<>
              <p>Upload an AcroForm PDF containing the reviewed legal text and the required editable fields for this mandate type.</p>
              <label>Template identifier<input name="templateId" required maxLength={128} /></label>
              <label>Version to register<input name="templateVersion" type="number" min="1" step="1" required /></label>
              <label>Effective date<input name="effectiveDate" type="date" required /></label>
              {officialForm ? <label>PSRA {officialForm.id} form source<input type="url" readOnly value={officialForm.sourceUrl} /></label> : null}
              <label>Legal review reference<input name="legalReviewReference" maxLength={160} required /></label>
              <label>Reviewed template PDF<input name="agreement" type="file" accept=".pdf,application/pdf" required /></label>
              <label><input type="checkbox" required />{templateApproval}</label>
              <button type="submit" disabled={!officialForm}>Register template</button>
            </>)}
          </form>
        </details>
        {templates?.length ? <label>Agency-reviewed template<select value={templateId} onChange={event => { setTemplateId(event.currentTarget.value); }}>
          <option value="">Choose a template</option>
          {templates.map(template => <option key={template.documentId} value={template.documentId}>
            {template.templateId} · revision {String(template.templateVersion)} · effective {template.effectiveDate}
          </option>)}
        </select></label> : templates ? <p>No reviewed template has been registered for this instruction’s mandate and agency arrangement.</p> : null}
        {selectedTemplate ? <form key={selectedTemplate.documentId} onSubmit={event => {
          preparation(event, data => generateDraft(data, selectedTemplate), "Draft PDF generated. Open it for review and signature.");
        }}>
          {formControls(<>
            <label>Draft filename<input name="filename" defaultValue="Engagement letter draft.pdf" maxLength={500} required /></label>
            <MandateAuthorityFields appointmentType={appointmentType} />
            <MandateFeeAuthorityFields appointmentType={appointmentType} />
            {selectedTemplate.fieldInventory.map(name => <label key={name}>{name === "vat" ? "VAT" : humanise(name)}
              <textarea name={name} rows={2} maxLength={5000} required />
            </label>)}
            <label><input type="checkbox" required />{generationReview}</label>
            <button type="submit">Generate draft PDF</button>
          </>)}
        </form> : null}
        {generatedCopies.length ? <details>
          <summary>Review draft and attach licensee-signed copy</summary>
          <form onSubmit={event => {
            event.preventDefault();
            if (selectedDraft) preparation(event, data => attachPreparedIssue(data, selectedDraft), "Licensee-signed issue copy attached. Record issue after delivery.");
          }}>
            {formControls(<>
              <AgreementSelect label="Generated draft PDF" documents={generatedCopies} selected={draftId} onSelect={setDraftId} />
              {selectedDraft ? <button type="button" className="secondary" onClick={() => {
                openDocumentPreview({ source: { owner: "crm", documentId: selectedDraft.id }, filename: selectedDraft.filename, contentType: selectedDraft.contentType });
              }}>Open generated draft</button> : null}
              <label>Licensee-signed issue PDF<input name="agreement" type="file" accept=".pdf,application/pdf" required /></label>
              <label><input type="checkbox" required />{issueCopyReview}</label>
              <button type="submit">Attach licensee-signed issue copy</button>
            </>)}
          </form>
        </details> : null}
      </details> : null}
      {records && !readOnly ? <details className="property-composer">
        <summary>Record letter issued</summary>
        {canAttach ? attachmentForm() : null}
        {selectedIssue && provenance && canAttach ? <details>
          <summary>Attach delivery evidence</summary>
          <form onSubmit={event => { preparation(event, data => attachDelivery(data, selectedIssue), "Delivery evidence attached. Confirm the delivery details to record issue."); }}>
            {formControls(<>
              <label>Delivery evidence PDF<input name="agreement" type="file" accept=".pdf,application/pdf" required /></label>
              <button type="submit">Attach evidence PDF</button>
            </>)}
          </form>
        </details> : null}
        {issuedCopies.length ? <form onSubmit={event => { submit(event, "mandate.issue", issueInput, "Issue recorded."); }}>
          {formControls(<>
            <p>Use the exact engagement letter already issued outside DSH.</p>
            <AgreementSelect label="Issued agreement PDF" documents={issuedCopies} selected={issuedId} onSelect={id => { selectIssueCopy(id).catch(() => undefined); }} />
            <label>Agreement date<input type="date" name="agreementDate" /></label>
            <label>Service start date<input type="date" name="serviceCommencedDate" /></label>
            <fieldset className="record-choice-field">
              <legend>Required signatories</legend>
              {signatoryIds.map((id, index) => <label key={id}>
                <input type="checkbox" name="signatory" value={id} defaultChecked required />
                {partyLabel(id, index)}
              </label>)}
            </fieldset>
            {needsProvenance ? <button type="button" className="secondary" onClick={() => { selectIssueCopy(issuedId).catch(() => undefined); }}>Load issue copy provenance</button>
              : provenance ? <>
                <p>Generated from {provenance.templateId} · template revision {String(provenance.templateVersion)}</p>
                <p>{provenance.authorisedServices.map(humanise).join(" · ")} from {provenance.authorityStartsOn}{provenance.authorityEndsOn ? ` to ${provenance.authorityEndsOn}` : ""}</p>
                {provenance.fixedAgencyFeeAuthority ? <p>Fixed fee €{(provenance.fixedAgencyFeeAuthority.grossCents / 100).toFixed(2)} gross · {humanise(provenance.fixedAgencyFeeAuthority.chargeBasis)}</p> : null}
              </> : <fieldset>
              <legend>Template provenance</legend>
              <label>Template reference<input name="templateId" required maxLength={128} /></label>
              <label>Template revision<input name="templateVersion" type="number" min="1" step="1" required /></label>
              <label>Template SHA-256<input name="templateDigest" pattern={digestPattern} required /></label>
              <label>Input snapshot SHA-256<input name="inputSnapshotDigest" pattern={digestPattern} required /></label>
            </fieldset>}
            {!needsProvenance && !provenance ? <><MandateAuthorityFields appointmentType={appointmentType} /><MandateFeeAuthorityFields appointmentType={appointmentType} /></> : null}
            {records.length ? <label>Previous agreement to replace<select name="supersedesMandateId" defaultValue="">
              <option value="">No previous agreement selected</option>
              {records.map(record => <option key={record.id} value={record.id}>{formatDublinInstant(record.data.issuedAt)} · {humanise(record.data.status)} · {record.id.slice(-8)}</option>)}
            </select></label> : null}
            {provenance ? <fieldset>
              <legend>Delivery of the licensee-signed issue copy</legend>
              <label>Delivery evidence<select name="deliveryDocument" required value={deliveryId} onChange={event => { setDeliveryId(event.currentTarget.value); }}>
                <option value="">Choose delivery evidence</option>
                {deliveries.map(document => <option key={document.id} value={document.id}>{document.filename}</option>)}
              </select></label>
              <label>Actual delivery time (Irish time)<input type="datetime-local" name="deliveredAt" step="1" required /></label>
              <label>Delivery method<select name="deliveryMethod" required defaultValue="">
                <option value="">Choose a method</option><option value="email">Email</option><option value="post">Post</option>
                <option value="hand">Hand delivery</option><option value="external_esign">External signing service</option>
              </select></label>
              <label><input type="checkbox" required />{deliveryDeclaration}</label>
            </fieldset> : null}
            <label><input type="checkbox" required />I confirm this is the agreement letter that was issued.</label>
            <button type="submit" disabled={!signatoryIds.length || needsProvenance || Boolean(provenance && !deliveryId)}>Record issue</button>
          </>)}
        </form> : <p>{canAttach ? "Attach the issued agreement PDF to this instruction first." : "Ask an agency owner or administrator to attach the issued agreement PDF."}</p>}
      </details> : null}
    </> : null}
  </details>;
}
