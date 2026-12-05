import { createHash } from "node:crypto";
import { expect as browserExpect, type Frame, type Locator, type Response as PlaywrightResponse } from "@playwright/test";
import { PDFDocument } from "pdf-lib";
import { expect } from "vitest";

export async function waitForOperation(page: Frame, operation: string, action: () => Promise<void>): Promise<PlaywrightResponse> {
  const [response] = await Promise.all([
    page.page().waitForResponse(candidate => new URL(candidate.url()).pathname === `/api/crm/operations/${operation}`),
    action(),
  ]);
  return response;
}

interface ReturnedAgreementReview {
  readonly mandate: { readonly id: string; readonly revision: number; readonly data: { readonly instructionRevision: number } };
  readonly review: {
    readonly signedDocument: { readonly id: string; readonly version: number; readonly digest: string };
    readonly signedCopyReceivedAt: string;
    readonly signatures: readonly { readonly partyId: string; readonly signedAt: string }[];
    readonly outcome: string;
    readonly reasons: readonly string[];
  };
}

async function fileAndReviewReturn(panel: Frame, pending: Locator, input: {
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly feeTerms: string;
  readonly signers: readonly string[];
}): Promise<ReturnedAgreementReview> {
  await pending.getByText("Attach signed agreement PDF", { exact: true }).click();
  await pending.getByLabel("Signed PDF file").setInputFiles({
    name: input.filename, mimeType: "application/pdf", buffer: Buffer.from(input.bytes),
  });
  await pending.getByLabel("I reviewed this signed agreement PDF.").check();
  const uploaded = await waitForOperation(panel, "mandate.signed_document.upload", () => pending.getByRole("button", { name: "Attach PDF", exact: true }).click());
  expect(uploaded.status(), await uploaded.text()).toBe(200);
  const { result: { document } } = await uploaded.json() as { result: { document: { id: string } } };
  await pending.getByText("Attach signed agreement PDF", { exact: true }).click();
  await pending.getByText("Review returned agreement", { exact: true }).click();
  await pending.getByRole("combobox", { name: "Returned agreement PDF", exact: true }).selectOption(document.id);
  await pending.getByLabel("Fee terms on returned copy").fill(input.feeTerms);
  const received = currentDublinTimestamp();
  await pending.getByLabel("Signed copy received (Irish time)").fill(received);
  for (const name of input.signers) await pending.getByLabel(`Signature date for ${name}`, { exact: true }).fill(received.slice(0, 10));
  await pending.getByLabel(/I compared the returned copy with the delivered agreement/u).check();
  const reviewed = await waitForOperation(panel, "mandate.return.review", () => pending.getByRole("button", { name: "Record return review" }).click());
  expect(reviewed.status(), await reviewed.text()).toBe(200);
  return (await reviewed.json() as { result: ReturnedAgreementReview }).result;
}

async function checkRejectedExecution(panel: Frame, { mandate, review }: ReturnedAgreementReview): Promise<void> {
  const url = new URL(panel.url());
  const response = await panel.page().context().request.post(`${url.origin}/api/crm/operations/mandate.execute`, {
    headers: { origin: url.origin, "x-office-organisation": url.searchParams.get("organisation") ?? "" },
    data: { idempotencyKey: `browser-reject-changed-fee-${mandate.id}`, input: {
      id: mandate.id, expectedRevision: mandate.revision, expectedInstructionRevision: mandate.data.instructionRevision,
      signedDocumentId: review.signedDocument.id, expectedSignedDocumentVersion: review.signedDocument.version,
      expectedSignedDocumentDigest: review.signedDocument.digest, signedCopyReceivedAt: review.signedCopyReceivedAt,
      signatures: review.signatures.map(({ partyId, signedAt }) => ({ partyId, signedAt })),
      verificationDeclaration: "I verified that every required signatory signed a copy of the exact issued mandate document.",
    } },
  });
  expect(response.status(), await response.text()).toBe(422);
  expect(await response.json()).toMatchObject({ error: {
    code: "prerequisite", message: expect.stringContaining("returned-copy review for this exact PDF"),
  } });
}

function addSyntheticJointSignatures(document: PDFDocument, signerNames: readonly string[]) {
  signerNames.forEach((name, index) => {
    document.getPage(1).drawText(name, { x: 48, y: 126 - index * 18, size: 12 });
  });
}

function currentDublinTimestamp(): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Dublin", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    second: "2-digit", hourCycle: "h23",
  }).format(new Date()).replace(" ", "T");
}

export async function qualifyGeneratedMandate({ openPanel, readGeneratedDraft, signerNames, appointmentType = "seller" }: {
  readonly openPanel: () => Promise<Frame>;
  readonly readGeneratedDraft: (id: string) => Promise<string>;
  readonly signerNames: readonly string[];
  readonly appointmentType?: "seller" | "purchasing_client";
}): Promise<void> {
  const purchasing = appointmentType === "purchasing_client";
  const templateId = purchasing ? "synthetic-reviewed-purchasing-form" : "synthetic-reviewed-seller-form";
  const fields = [
    "licensee_details", "client_details", "representative_authority", "property_service", "subject_matter",
    "commission_fee_and_payment", "vat", "outlays", "agreement_period", "termination", "aml_reporting",
    "conflict_of_interest", "professional_indemnity", "records_kept", "client_account_bank", "client_money_interest",
    "complaints_redress", "licensee_signatory_name",
    ...purchasing ? ["purchase_search_scope"] : ["advised_market_value", "percentage_fee_estimate",
      "advertising_terms_outlay", "client_disposal_obligations", "financial_services_intent"],
  ];
  const feeTerms = "1% of the achieved price plus VAT";
  const fieldValues = Object.fromEntries(fields.map(name => [name, name === "commission_fee_and_payment"
    ? feeTerms : `Reviewed value for ${name.replaceAll("_", " ")}`]));
  const template = await PDFDocument.create();
  const form = template.getForm();
  for (let offset = 0; offset < fields.length; offset += 12) {
    const sheet = template.addPage();
    fields.slice(offset, offset + 12).forEach((name, row) => {
      const y = 720 - row * 50;
      sheet.drawText(name.replaceAll("_", " "), { x: 48, y: y + 23, size: 10 });
      form.createTextField(name).addToPage(sheet, { x: 48, y, width: 480, height: 20 });
    });
  }
  const effectiveDate = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  let panel = await openPanel();
  await panel.getByText("Engagement letters", { exact: true }).click();
  await panel.getByText("Prepare engagement letter", { exact: true }).click();
  await panel.getByText("Register an agency-reviewed PDF template", { exact: true }).click();
  await panel.getByText("Required PDF field names", { exact: true }).click();
  await browserExpect(panel.getByText("commission_fee_and_payment", { exact: true })).toBeVisible();
  await panel.getByLabel("Template identifier").fill(templateId);
  await panel.getByLabel("Version to register").fill("1");
  await panel.getByLabel("Effective date").fill(effectiveDate);
  await browserExpect(panel.getByLabel(`PSRA ${purchasing ? "B2" : "B1"} form source`)).toHaveValue(purchasing
    ? "https://www.psr.ie/licensees/letters-of-engagement/purchase/" : "https://www.psr.ie/licensees/letters-of-engagement/sale-by-any-means/");
  await panel.getByLabel("Legal review reference").fill("Synthetic qualification review");
  const templateBytes = await template.save();
  await panel.getByLabel("Reviewed template PDF").setInputFiles({
    name: "Synthetic engagement template.pdf", mimeType: "application/pdf", buffer: Buffer.from(templateBytes),
  });
  await panel.getByLabel(/I confirm this agency may use this template/u).check();
  const approved = await waitForOperation(panel, "mandate.template.upload", () => panel.getByRole("button", { name: "Register template" }).click());
  expect(approved.status(), await approved.text()).toBe(200);
  for (const [name, value] of Object.entries(fieldValues)) {
    await panel.locator(`textarea[name="${name}"]`).fill(value);
  }
  for (const service of [purchasing ? "Purchase search" : "Marketing", "Viewings", "Offer handling"]) {
    await panel.getByRole("checkbox", { name: service, exact: true }).check();
  }
  await panel.getByLabel("Authority starts on").fill(effectiveDate);
  await panel.getByLabel(/I reviewed every populated field/u).check();
  const generated = await waitForOperation(panel, "mandate.document.generate", () => panel.getByRole("button", { name: "Generate draft PDF" }).click());
  expect(generated.status(), await generated.text()).toBe(200);
  const { result: { document: draft } } = await generated.json() as { result: { document: { id: string; digest: string } } };
  const contentBase64 = await readGeneratedDraft(draft.id);
  const fixedCopy = await PDFDocument.load(Buffer.from(contentBase64, "base64"));
  expect(fixedCopy.getForm().getFields()).toHaveLength(0);
  fixedCopy.getPage(1).drawText("Synthetic licensee signature", { x: 48, y: 145, size: 12 });
  const signedPdf = Buffer.from(await fixedCopy.save());
  expect(createHash("sha256").update(signedPdf).digest("base64url")).not.toBe(draft.digest);

  await panel.page().close();
  panel = await openPanel();
  await panel.getByText("Engagement letters", { exact: true }).click();
  await panel.getByText("Prepare engagement letter", { exact: true }).click();
  await panel.getByText("Review draft and attach licensee-signed copy", { exact: true }).click();
  await panel.getByRole("combobox", { name: "Generated draft PDF", exact: true }).selectOption(draft.id);
  const issueFile = panel.getByLabel("Licensee-signed issue PDF");
  await issueFile.setInputFiles({ name: "Unsigned engagement letter.pdf", mimeType: "application/pdf", buffer: Buffer.from(contentBase64, "base64") });
  await panel.getByLabel(/I verified that this fixed PDF was signed by the licensee/u).check();
  const unsigned = await waitForOperation(panel, "mandate.issued_document.upload", () => panel.getByRole("button", { name: "Attach licensee-signed issue copy" }).click());
  expect(unsigned.status(), await unsigned.text()).toBe(422);
  await browserExpect(panel.getByRole("alert")).toHaveText(/must include the licensee signature/u);
  await issueFile.setInputFiles({ name: "Licensee-signed engagement letter.pdf", mimeType: "application/pdf", buffer: signedPdf });
  const filed = await waitForOperation(panel, "mandate.issued_document.upload", () => panel.getByRole("button", { name: "Attach licensee-signed issue copy" }).click());
  expect(filed.status(), await filed.text()).toBe(200);
  const fileAcknowledgedAt = Math.floor(Date.now() / 1000);
  const { result: { document: issueCopy } } = await filed.json() as { result: { document: { id: string } } };
  await panel.page().close();
  panel = await openPanel();
  await panel.getByText("Engagement letters", { exact: true }).click();
  await panel.getByText("Record letter issued", { exact: true }).click();
  const provenance = await waitForOperation(panel, "mandate.issued_document.get", async () => {
    await panel.getByRole("combobox", { name: "Issued agreement PDF", exact: true }).selectOption(issueCopy.id);
  });
  expect(provenance.status(), await provenance.text()).toBe(200);
  await browserExpect(panel.getByText(`Generated from ${templateId} · template revision 1`, { exact: true })).toBeVisible();
  await browserExpect(panel.getByRole("button", { name: "Record issue" })).toBeDisabled();
  const deliveryEvidence = await PDFDocument.create();
  deliveryEvidence.addPage().drawText("Synthetic delivery receipt for the exact licensee-signed agreement.", { x: 48, y: 720, size: 12 });
  await panel.getByText("Attach delivery evidence", { exact: true }).click();
  await panel.getByLabel("Delivery evidence PDF").setInputFiles({
    name: "Synthetic delivery evidence.pdf", mimeType: "application/pdf", buffer: Buffer.from(await deliveryEvidence.save()),
  });
  const deliveryReceipt = await waitForOperation(panel, "mandate.delivery_document.upload", () => panel.getByRole("button", { name: "Attach evidence PDF" }).click());
  expect(deliveryReceipt.status(), await deliveryReceipt.text()).toBe(200);
  const { result: { document: deliveryDocument } } = await deliveryReceipt.json() as { result: { document: { id: string } } };
  await panel.page().close();
  panel = await openPanel();
  await panel.getByText("Engagement letters", { exact: true }).click();
  await panel.getByText("Record letter issued", { exact: true }).click();
  await panel.getByRole("combobox", { name: "Issued agreement PDF", exact: true }).selectOption(issueCopy.id);
  await panel.getByRole("combobox", { name: "Delivery evidence", exact: true }).selectOption(deliveryDocument.id);
  await expect.poll(() => Math.floor(Date.now() / 1000), { timeout: 3000 }).toBeGreaterThan(fileAcknowledgedAt);
  await panel.getByLabel("Actual delivery time (Irish time)").fill(currentDublinTimestamp());
  await panel.getByRole("combobox", { name: "Delivery method", exact: true }).selectOption("email");
  await panel.getByLabel(/I verified that the evidence records delivery/u).check();
  await panel.getByLabel("Agreement date", { exact: true }).fill(effectiveDate);
  for (const name of signerNames) await browserExpect(panel.getByRole("checkbox", { name, exact: true })).toBeChecked();
  await panel.getByLabel("I confirm this is the agreement letter that was issued.").check();
  const issued = await waitForOperation(panel, "mandate.issue", () => panel.getByRole("button", { name: "Record issue" }).click());
  expect(issued.status(), await issued.text()).toBe(200);
  expect(await issued.json()).toMatchObject({ result: { data: { deliveryEvidence: { document: { id: deliveryDocument.id }, method: "email" } } } });
  if (purchasing) expect(await issued.json()).toMatchObject({ result: { data: {
    appointmentType, instructionId: null, instructionRevision: null, authorisedServices: ["purchase_search", "viewings", "offer_handling"],
  } } });
  await browserExpect(panel.getByRole("heading", { name: "Awaiting signed copy" })).toBeVisible();

  const changedFeeTerms = "2% of the achieved price plus VAT";
  const changedCopy = await PDFDocument.load(templateBytes);
  const changedForm = changedCopy.getForm();
  for (const [name, value] of Object.entries(fieldValues)) {
    changedForm.getTextField(name).setText(name === "commission_fee_and_payment" ? changedFeeTerms : value);
  }
  changedForm.flatten({ updateFieldAppearances: true });
  changedCopy.getPage(1).drawText("Synthetic licensee signature", { x: 48, y: 145, size: 12 });
  addSyntheticJointSignatures(changedCopy, signerNames);
  const pending = panel.locator("section").filter({ has: panel.getByRole("heading", { name: "Awaiting signed copy" }) });
  const rejected = await fileAndReviewReturn(panel, pending, {
    filename: "Returned agreement with changed fee.pdf", bytes: await changedCopy.save(),
    feeTerms: changedFeeTerms, signers: signerNames,
  });
  expect(rejected.review).toMatchObject({ outcome: "rejected", reasons: ["fee_terms_changed"] });
  await browserExpect(pending.getByText("Fee terms changed", { exact: true })).toBeVisible();
  await browserExpect(pending.getByRole("button", { name: "Record verification" })).toHaveCount(0);
  await checkRejectedExecution(panel, rejected);

  const returnCopy = await PDFDocument.load(signedPdf);
  addSyntheticJointSignatures(returnCopy, signerNames);
  const accepted = await fileAndReviewReturn(panel, pending, {
    filename: "Corrected returned agreement.pdf", bytes: await returnCopy.save(),
    feeTerms, signers: signerNames,
  });
  expect(accepted.review).toMatchObject({ outcome: "accepted", reasons: [] });
  expect(accepted.review.signedDocument.digest).not.toBe(rejected.review.signedDocument.digest);
  await pending.getByLabel(/I verified that every required signatory/u).check();
  const verified = await waitForOperation(panel, "mandate.execute", () => pending.getByRole("button", { name: "Record verification" }).click());
  expect(verified.status(), await verified.text()).toBe(200);
  expect(await verified.json()).toMatchObject({ result: { id: accepted.mandate.id, data: {
    status: "executed", signedDocument: { id: accepted.review.signedDocument.id },
  } } });
  await browserExpect(pending.getByRole("heading", { name: "Awaiting signed copy" })).toHaveCount(0);
  await browserExpect(panel.getByText("Fee terms changed", { exact: true })).toBeVisible();
}
