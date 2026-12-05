import { createHash } from "node:crypto";
import { expect } from "@playwright/test";
import { test } from "./embedded-office.js";
import { fulfilOperation, instruction, instructionRecord, profile, property } from "./properties-test-support.js";

test("records an issued engagement letter, verifies its signed copy and confirms a separate lapse", async ({ page }) => {
  const detail = property("property-mandate", "Engagement letter property");
  const selected = instruction("instruction-mandate");
  const metadata = { contentType: "application/pdf", ownerKind: "instruction", ownerId: selected.id, accessLevel: "restricted", verificationStatus: "reviewed" };
  const issuedPdf = Buffer.from("%PDF-1.4\nSynthetic issued agreement\n%%EOF");
  const signedPdf = Buffer.from("%PDF-1.4\nSynthetic signed agreement\n%%EOF");
  const document = { ...metadata, id: "issued-1", filename: "Issued agreement.pdf", revision: 3, digest: createHash("sha256").update(issuedPdf).digest("base64url"), source: "mandate_issued_pdf" };
  const signedCopy = { ...metadata, id: "signed-1", filename: "Signed agreement.pdf", revision: 2, digest: createHash("sha256").update(signedPdf).digest("base64url"), source: "mandate_signed_copy",
    sourceReference: `mandate:mandate-current:issued:${document.id}:${String(document.revision)}:${document.digest}` };
  const issued = {
    id: "mandate-current", revision: 1, signatureReturnRecordOverdue: false,
    data: {
      instructionId: selected.id, instructionRevision: selected.revision, status: "issued",
      issueDueDate: "2026-11-18", returnDueDate: "2026-11-27", issuedAt: "2026-11-09T12:00:00Z",
      requiredSignatoryPartyIds: ["client-1"], issuedDocument: { id: document.id, version: document.revision, digest: document.digest }, signedCopyReceivedAt: null,
    },
  };
  const overdue = { ...issued, id: "mandate-overdue", signatureReturnRecordOverdue: true,
    data: { ...issued.data, issuedDocument: { id: "older-pdf", version: 1, digest: "d".repeat(64) } } };
  const attached: (typeof document | typeof signedCopy)[] = [];
  const recordedOperations: string[] = [];
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1) ?? "";
    const body = route.request().postDataJSON() as { input?: Record<string, unknown>; idempotencyKey?: string };
    switch (operation) {
      case "property.work.get":
        return fulfilOperation(route, { property: detail, instructions: [selected], selectedInstruction: selected, counts: {} });
      case "instruction.get": return fulfilOperation(route, instructionRecord(selected, detail.id));
      case "property.work.list": return fulfilOperation(route, { items: [], next: null });
      case "mandate.list":
        expect(body.input).toEqual({ instructionId: selected.id });
        return fulfilOperation(route, { records: [overdue], next: null });
      case "document.search":
        expect(body.input).toEqual({ ownerKind: "instruction", ownerId: selected.id, classification: "agreement" });
        return fulfilOperation(route, { documents: attached });
      case "document.create":
        expect(body.idempotencyKey).toMatch(/^mandate-attachment:/u);
        expect(body.input).toMatchObject({
          ownerKind: "instruction", ownerId: selected.id, classification: "agreement",
          source: "mandate_issued_pdf", verificationStatus: "reviewed", accessLevel: "restricted",
          filename: document.filename, contentType: "application/pdf", contentBase64: issuedPdf.toString("base64"),
        });
        attached.push(document);
        return fulfilOperation(route, { document });
      case "mandate.signed_document.upload":
        expect(body.idempotencyKey).toMatch(/^mandate-attachment:/u);
        expect(body.input).toMatchObject({
          id: issued.id, expectedRevision: issued.revision,
          filename: signedCopy.filename, contentBase64: signedPdf.toString("base64"),
        });
        attached.push(signedCopy);
        return fulfilOperation(route, { document: signedCopy });
      case "mandate.issue":
        expect(body.idempotencyKey).toMatch(/^mandate\.issue:/u);
        expect(body.input).toMatchObject({
          appointmentType: "seller", instructionId: selected.id, expectedInstructionRevision: selected.revision,
          agreementDate: "2026-11-06", requiredSignatoryPartyIds: ["client-1"],
          issuedDocumentId: document.id, expectedIssuedDocumentVersion: document.revision,
          expectedIssuedDocumentDigest: document.digest,
        });
        recordedOperations.push(operation);
        return fulfilOperation(route, issued);
      case "mandate.execute":
        expect(body.idempotencyKey).toMatch(/^mandate\.execute:/u);
        expect(body.input).toMatchObject({
          id: issued.id, expectedRevision: issued.revision, expectedInstructionRevision: selected.revision,
          signedDocumentId: signedCopy.id, expectedSignedDocumentVersion: signedCopy.revision, expectedSignedDocumentDigest: signedCopy.digest,
          signedCopyReceivedAt: "2026-11-20T12:00:00.000Z", signatures: [{ partyId: "client-1", signedAt: "2026-11-19" }],
        });
        recordedOperations.push(operation);
        return fulfilOperation(route, { ...issued, revision: 2, data: { ...issued.data, status: "executed", signedCopyReceivedAt: "2026-11-20T12:00:00.000Z" } });
      case "mandate.lapse":
        expect(body.idempotencyKey).toMatch(/^mandate\.lapse:/u);
        expect(body.input).toEqual({
          id: overdue.id, expectedRevision: overdue.revision,
          confirmationDeclaration: "I confirmed that no signed copy was received by the recorded return deadline.",
        });
        recordedOperations.push(operation);
        return fulfilOperation(route, { ...overdue, revision: 2, data: { ...overdue.data, status: "lapsed" } });
      default: return fulfilOperation(route, {});
    }
  });

  await page.goto(`/account-proof#properties/proof-org/${detail.id}/instructions/${selected.id}/documents`);
  await page.getByText("Engagement letters", { exact: true }).click();
  await expect(page.getByRole("heading", { name: "Return overdue" })).toBeVisible();

  await page.getByText("Record letter issued", { exact: true }).click();
  await page.getByText("Attach issued agreement PDF", { exact: true }).click();
  await page.getByLabel("Issued PDF file").setInputFiles({ name: document.filename, mimeType: "application/pdf", buffer: Buffer.from("Plain text") });
  await page.getByLabel("I reviewed this issued agreement PDF.").check();
  await page.getByRole("button", { name: "Attach PDF", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("Choose a valid agreement PDF.");
  expect(attached).toHaveLength(0);
  await page.getByLabel("Issued PDF file").setInputFiles({ name: document.filename, mimeType: "application/pdf", buffer: issuedPdf });
  await page.getByLabel("I reviewed this issued agreement PDF.").check();
  await page.getByRole("button", { name: "Attach PDF", exact: true }).click();
  await expect(page.getByText("Issued agreement PDF attached.")).toBeVisible();
  await page.getByRole("combobox", { name: /Issued agreement PDF/u }).selectOption(document.id);
  await page.getByLabel("Agreement date", { exact: true }).fill("2026-11-06");
  await page.getByRole("checkbox", { name: "Marketing", exact: true }).check();
  await page.getByLabel("Authority starts on").fill("2026-11-06");
  await page.getByLabel("Template reference").fill("seller-template");
  await page.getByLabel("Template revision").fill("3");
  await page.getByLabel("Template SHA-256").fill("c".repeat(64));
  await page.getByLabel("Input snapshot SHA-256").fill("d".repeat(64));
  await page.getByLabel("I confirm this is the agreement letter that was issued.").check();
  await page.getByRole("button", { name: "Record issue" }).click();
  await expect(page.getByRole("heading", { name: "Awaiting signed copy" })).toBeVisible();

  const pending = page.locator("section").filter({ has: page.getByRole("heading", { name: "Awaiting signed copy" }) });
  await pending.getByText("Attach signed agreement PDF", { exact: true }).click();
  await pending.getByLabel("Signed PDF file").setInputFiles({ name: signedCopy.filename, mimeType: "application/pdf", buffer: signedPdf });
  await pending.getByLabel("I reviewed this signed agreement PDF.").check();
  await pending.getByRole("button", { name: "Attach PDF", exact: true }).click();
  await expect(page.getByText("Signed agreement PDF attached.")).toBeVisible();
  await pending.getByText("Verify signed copy", { exact: true }).click();
  await pending.getByRole("combobox", { name: "Signed agreement PDF", exact: true }).selectOption(signedCopy.id);
  await pending.getByLabel("Signed copy received (Irish time)").fill("2026-11-20T12:00");
  await pending.getByLabel(/Signature date for/u).fill("2026-11-19");
  await pending.getByLabel(/I verified that every required signatory/u).check();
  await pending.getByRole("button", { name: "Record verification" }).click();
  await expect(page.getByRole("heading", { name: "Signed and verified" })).toBeVisible();

  await page.getByText("Record lapse", { exact: true }).click();
  await page.getByLabel(/I confirmed that no signed copy/u).check();
  await page.getByRole("button", { name: "Confirm lapse" }).click();
  await expect(page.getByRole("heading", { name: "Lapsed" })).toBeVisible();
  expect(recordedOperations).toEqual(["mandate.issue", "mandate.execute", "mandate.lapse"]);
});
