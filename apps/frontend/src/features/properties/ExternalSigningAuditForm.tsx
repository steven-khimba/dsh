import { useState, type SubmitEvent } from "react";
import type { PropertyClient } from "../../adapters/property-client.js";
import { encodeSignedReport } from "../../adapters/property-register-client.js";
import { errorMessage, formText, idempotencyKey, Status } from "./internal.js";
import { dublinDateTimeIso } from "./viewing-workflow.js";

const declaration = "I verified that this provider audit trail identifies the issuer and every required recipient and binds completion to the exact issued and returned PDFs.";

export interface ExternalSigningAuditEvidence {
  readonly mandateId: string;
  readonly document: { readonly id: string; readonly version: number; readonly digest: string };
  readonly issuedDocument: { readonly id: string; readonly version: number; readonly digest: string };
  readonly returnedDocument: { readonly id: string; readonly version: number; readonly digest: string };
  readonly deliveryDocument: { readonly id: string; readonly version: number; readonly digest: string };
  readonly providerName: string;
  readonly providerEnvelopeReference: string;
  readonly issuerName: string;
  readonly issuerReference: string;
  readonly recipients: readonly { readonly partyId: string; readonly providerRecipientReference: string }[];
  readonly completedAt: string;
  readonly verificationStatus: "staff_verified_provider_audit_not_provider_certified";
}

export interface ExternalAuditDocument {
  readonly id: string; readonly revision: number; readonly digest: string; readonly filename: string;
  readonly contentType: string; readonly ownerKind: string; readonly ownerId: string; readonly source: string;
  readonly verificationStatus: string; readonly accessLevel: string; readonly auditEvidence: ExternalSigningAuditEvidence;
}

interface ReturnedDocument {
  readonly id: string; readonly revision: number; readonly digest: string; readonly filename: string;
}

export function ExternalSigningAuditForm({ client, record, owner, returnedDocuments, labels, onAttached }: {
  readonly client: Pick<PropertyClient, "mutate">;
  readonly record: {
    readonly id: string; readonly revision: number;
    readonly issuedDocument: { readonly id: string };
    readonly deliveryDocumentId: string;
    readonly requiredSignatoryPartyIds: readonly string[];
  };
  readonly owner: { readonly kind: string; readonly id: string };
  readonly returnedDocuments: readonly ReturnedDocument[];
  readonly labels: ReadonlyMap<string, string>;
  readonly onAttached: (document: ExternalAuditDocument) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ readonly message: string; readonly error?: boolean }>();

  async function submit(form: HTMLFormElement) {
    if (busy) return;
    const data = new FormData(form);
    const returned = returnedDocuments.find(document => document.id === formText(data, "documentId"));
    const file = data.get("agreement");
    if (!returned) {
      setFeedback({ message: "Choose the exact returned agreement PDF.", error: true });
      return;
    }
    if (!(file instanceof File) || !file.size || file.size > 20 * 1024 * 1024 || !/\.pdf$/iu.test(file.name)
      || await file.slice(0, 5).text() !== "%PDF-") {
      setFeedback({ message: "Choose a valid provider audit PDF up to 20 MB.", error: true });
      return;
    }
    const recipients = record.requiredSignatoryPartyIds.map(partyId => ({
      partyId, providerRecipientReference: formText(data, `provider-recipient-${partyId}`).trim(),
    }));
    setBusy(true);
    setFeedback(undefined);
    try {
      const result = await client.mutate<{ document: Omit<ExternalAuditDocument, "auditEvidence">; auditEvidence: ExternalSigningAuditEvidence }>(
        "mandate.esign_audit_document.upload", {
          id: record.id, expectedRevision: record.revision,
          signedDocumentId: returned.id, expectedSignedDocumentVersion: returned.revision,
          expectedSignedDocumentDigest: returned.digest,
          providerName: formText(data, "providerName").trim(), providerEnvelopeReference: formText(data, "providerEnvelopeReference").trim(),
          issuerName: formText(data, "issuerName").trim(), issuerReference: formText(data, "issuerReference").trim(),
          recipients, completedAt: dublinDateTimeIso(formText(data, "completedAt")), filename: file.name,
          contentBase64: await encodeSignedReport(file), verificationDeclaration: declaration,
        }, idempotencyKey("mandate-external-audit"),
      );
      const { document, auditEvidence } = result;
      if (document.ownerKind !== owner.kind || document.ownerId !== owner.id || document.contentType !== "application/pdf"
        || document.source !== "mandate_external_signing_audit" || document.accessLevel !== "restricted"
        || auditEvidence.mandateId !== record.id || document.id !== auditEvidence.document.id
        || document.revision !== auditEvidence.document.version || document.digest !== auditEvidence.document.digest
        || auditEvidence.issuedDocument.id !== record.issuedDocument.id || auditEvidence.returnedDocument.id !== returned.id
        || auditEvidence.deliveryDocument.id !== record.deliveryDocumentId) {
        throw new Error("The CRM returned provider evidence for a different engagement letter.");
      }
      onAttached({ ...document, auditEvidence });
      form.reset();
      setFeedback({ message: "Provider audit trail attached. Select it when reviewing the return." });
    } catch (error) {
      setFeedback({ message: errorMessage(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  return <details className="property-composer"><summary>Attach external signing audit trail</summary>
    {feedback ? <Status message={feedback.message} error={feedback.error === true} /> : null}
    <form onSubmit={(event: SubmitEvent<HTMLFormElement>) => { event.preventDefault(); submit(event.currentTarget).catch(() => undefined); }}>
      <fieldset disabled={busy}>
        <p>Upload the provider’s completion or audit PDF. Staff must identify the issuer, envelope and every required recipient. DSH does not certify the provider or infer signatures from an email or filename.</p>
        <label>Externally signed returned agreement<select name="documentId" required defaultValue=""><option value="">Choose an attached PDF</option>
          {returnedDocuments.map(document => <option key={document.id} value={document.id}>{document.filename} · revision {String(document.revision)}</option>)}
        </select></label>
        <label>Signing provider<input name="providerName" maxLength={200} required /></label>
        <label>Provider envelope reference<input name="providerEnvelopeReference" maxLength={500} required /></label>
        <label>Issuer name<input name="issuerName" maxLength={300} required /></label>
        <label>Provider issuer reference<input name="issuerReference" maxLength={500} required /></label>
        {record.requiredSignatoryPartyIds.map((id, index) => <label key={id}>Provider recipient reference for {labels.get(id) ?? `Signatory ${String(index + 1)} · ${id}`}
          <input name={`provider-recipient-${id}`} maxLength={500} required />
        </label>)}
        <label>Provider completion time (Irish time)<input type="datetime-local" name="completedAt" step="1" required /></label>
        <label>Provider audit PDF<input name="agreement" type="file" accept=".pdf,application/pdf" required /></label>
        <label><input type="checkbox" required />{declaration}</label>
        <button type="submit">Attach provider audit trail</button>
      </fieldset>
    </form>
  </details>;
}
