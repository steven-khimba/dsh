import { expect, type Frame } from "@playwright/test";
import { PDFDocument } from "pdf-lib";
import { waitForOperation } from "./mandate-browser-qualification.js";

type Classification = "verified_current" | "historical_evidence" | "requires_reengagement";

function localInput(date: Date): string {
  const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return shifted.toISOString().slice(0, 16);
}

function dateInput(date: Date): string {
  return localInput(date).slice(0, 10);
}

async function pdf(filename: string, text: string) {
  const document = await PDFDocument.create();
  document.addPage().drawText(text, { x: 48, y: 740 });
  return { name: filename, mimeType: "application/pdf", buffer: Buffer.from(await document.save()) };
}

export async function qualifyLegacyMandate({ openPanel, classification, clientName }: {
  readonly openPanel: () => Promise<Frame>;
  readonly classification: Classification;
  readonly clientName: string;
}) {
  const now = new Date();
  const agreementAt = new Date(now.getTime() - 45 * 24 * 60 * 60 * 1000);
  const signedAt = new Date(agreementAt.getTime() + 24 * 60 * 60 * 1000);
  const deliveredAt = new Date(signedAt.getTime() + 24 * 60 * 60 * 1000);
  const returnedAt = new Date(deliveredAt.getTime() + 24 * 60 * 60 * 1000);
  const confirmedAt = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const authorityEnds = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  const agreement = await pdf(`${classification}-legacy-agreement.pdf`, `Synthetic ${classification} legacy agreement`);
  const currentEvidence = await pdf(`${classification}-current-authority.pdf`, `Synthetic ${classification} current client authority`);
  let page = await openPanel();
  await page.getByText("Engagement letters", { exact: true }).click();
  await page.getByText("Review a legacy agreement", { exact: true }).click();
  await page.getByText("Attach reviewed legacy agreement", { exact: true }).click();
  await page.getByLabel("Legacy agreement PDF").setInputFiles(agreement);
  await page.getByLabel(/I reviewed this exact legacy PDF/u).first().check();
  const uploaded = await waitForOperation(page, "mandate.legacy_document.upload", () => page.getByRole("button", { name: "Attach legacy agreement" }).click());
  expect(uploaded.status(), await uploaded.text()).toBe(200);

  if (classification === "verified_current") {
    await page.getByText("Attach current client authority evidence", { exact: true }).click();
    await page.getByLabel("Current authority evidence PDF").setInputFiles(currentEvidence);
    await page.getByLabel(/I reviewed this exact legacy PDF/u).last().check();
    const evidence = await waitForOperation(page, "mandate.legacy_document.upload", () => page.getByRole("button", { name: "Attach current evidence" }).click());
    expect(evidence.status(), await evidence.text()).toBe(200);
  }

  await page.getByLabel("Reviewed legacy agreement").selectOption({ label: `${agreement.name} · revision 1` });
  await page.getByLabel("Migration classification").selectOption(classification);
  await page.getByLabel("Agreement date", { exact: true }).fill(dateInput(agreementAt));
  await page.getByLabel("Observed licensee signature time (Irish time)").fill(localInput(signedAt));
  if (classification === "verified_current") {
    await page.getByLabel("Separate current authority evidence").selectOption({ label: `${currentEvidence.name} · revision 1` });
    await page.getByLabel("Original issue delivery time (Irish time)").fill(localInput(deliveredAt));
    await page.getByLabel("Client return time (Irish time)").fill(localInput(returnedAt));
    await page.getByLabel("Current authority confirmed (Irish time)").fill(localInput(confirmedAt));
    await page.getByLabel(new RegExp(`Observed signature date for ${clientName}`, "u")).fill(dateInput(returnedAt));
    await page.getByRole("checkbox", { name: "Marketing", exact: true }).check();
    await page.getByLabel("Authority starts on").fill(dateInput(agreementAt));
    await page.getByLabel("Authority ends on").fill(dateInput(authorityEnds));
    await page.getByLabel(/I verified from the attached current client evidence/u).check();
  }
  await page.getByLabel("Review decision and evidence").fill(`Synthetic ${classification} migration decision based only on the exact reviewed documents.`);
  await page.getByLabel(/I reviewed this exact legacy agreement and classified it/u).check();
  const classified = await waitForOperation(page, "mandate.legacy.classify", () => page.getByRole("button", { name: "Record migration classification" }).click());
  expect(classified.status(), await classified.text()).toBe(200);
  const heading = classification === "verified_current" ? /Legacy agreement · verified current to/u
    : classification === "historical_evidence" ? "Legacy agreement · historical evidence" : "Re-engagement required";
  await expect(page.getByRole("heading", { name: heading })).toBeVisible();
  await expect(page.getByText(classification === "verified_current" ? "Verified current" : classification === "historical_evidence" ? "Historical evidence" : "Requires reengagement", { exact: true })).toBeVisible();
  await page.page().close();
  page = await openPanel();
  await page.getByText("Engagement letters", { exact: true }).click();
  await expect(page.getByRole("heading", { name: heading })).toBeVisible();
}
