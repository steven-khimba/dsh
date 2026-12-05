import { expect as browserExpect, type BrowserContext, type Frame } from "@playwright/test";
import { expect } from "vitest";
import { waitForOperation } from "./mandate-browser-qualification.js";

interface Fixture {
  readonly primaryAgency: string;
  readonly primaryUser: string;
  readonly authenticatedContext: (userId: string) => Promise<BrowserContext>;
  readonly openOfficePanel: (context: BrowserContext, organisation: string, hash: string) => Promise<Frame>;
  readonly seedOperation: <T = unknown>(name: string, input: unknown, key?: string) => Promise<T>;
  readonly syntheticAgreement: (filename: string, label: string) => Promise<{ name: string; mimeType: string; buffer: Buffer }>;
  readonly seedCommencedLetting: (input: { reference: string; address: string; rent: number; deposit: number; commencement: string; key: string }) => Promise<{
    mandate: { id: string; revision: number }; letting: { id: string; revision: number };
  }>;
}

export async function qualifyResidentialTenancy({ primaryAgency, primaryUser, authenticatedContext, openOfficePanel,
  seedOperation, syntheticAgreement, seedCommencedLetting }: Fixture) {
  const { mandate, letting } = await seedCommencedLetting({
    reference: "QUAL-CRM-RTB", address: "28 Qualification Row", rent: 160_000, deposit: 80_000, commencement: "2026-09-01", key: "browser-rtb-deadline",
  });
  const draft = await seedOperation<{ id: string; revision: number }>("managed_tenancy.draft", {
    transactionId: letting.id, expectedTransactionRevision: letting.revision, mandateId: mandate.id,
    expectedMandateRevision: mandate.revision, collectionMode: "landlord_direct",
  }, "browser-rtb-tenancy-draft");
  const active = await seedOperation<{ id: string; revision: number }>("managed_tenancy.activate", {
    id: draft.id, expectedRevision: draft.revision,
    authorityDeclaration: "I verified that the signed landlord mandate authorises ongoing management and the selected rent collection arrangement.",
  }, "browser-rtb-tenancy-activate");
  await seedOperation("managed_tenancy.cases.create", {
    tenancyId: active.id, expectedTenancyRevision: active.revision, caseKind: "inspection",
    title: "Synthetic inspection diary entry", notes: null, priority: "routine", dueDate: "2026-11-25",
  }, "browser-rtb-today-inspection");
  const evidence = await Promise.all(["2026-09-13", "2026-09-14"].map(async date => {
    const pdf = await syntheticAgreement(`receipt-${date}.pdf`, `Synthetic tenant receipt dated ${date}`);
    const result = await seedOperation<{ document: { id: string } }>("document.create", {
      ownerKind: "letting_transaction", ownerId: letting.id, classification: "correspondence",
      source: "rtb_notice_receipt", verificationStatus: "reviewed", accessLevel: "restricted",
      filename: pdf.name, contentType: pdf.mimeType, contentBase64: pdf.buffer.toString("base64"),
    }, `browser-rtb-evidence-${date}`);
    return { date, id: result.document.id };
  }));
  const rtbPdf = await syntheticAgreement("rtb-copy-receipt.pdf", "Synthetic RTB copy receipt dated 2026-09-14");
  const rtbEvidence = await seedOperation<{ document: { id: string } }>("document.create", {
    ownerKind: "letting_transaction", ownerId: letting.id, classification: "correspondence",
    source: "rtb_notice_receipt", verificationStatus: "reviewed", accessLevel: "restricted",
    filename: rtbPdf.name, contentType: rtbPdf.mimeType, contentBase64: rtbPdf.buffer.toString("base64"),
  }, "browser-rtb-copy-receipt");
  const context = await authenticatedContext(primaryUser);
  try {
    const casesResponse = () => context.waitForEvent("response", { timeout: 10_000,
      predicate: response => new URL(response.url()).pathname === "/api/crm/operations/managed_tenancy.cases.due" });
    const casesLoaded = casesResponse();
    const page = await openOfficePanel(context, primaryAgency, "#today");
    const firstCases = await casesLoaded;
    expect(firstCases.status(), await firstCases.text()).toBe(200);
    expect(await firstCases.json()).toMatchObject({ result: { cases: expect.arrayContaining([expect.objectContaining({
      tenancyId: active.id, caseKind: "inspection", status: "overdue",
    })]) } });
    const reminder = page.getByRole("link", { name: /Inspection · 28 Qualification Row/u });
    await browserExpect(reminder).toBeVisible();
    await reminder.click();
    await page.getByText("Residential notice deadlines", { exact: true }).click();
    const tenant = page.getByRole("group", { name: "Synthetic Tenant", exact: true });
    const rtb = page.getByRole("group", { name: "RTB", exact: true });
    await rtb.getByLabel("Receipt date").fill("2026-09-14");
    await rtb.getByRole("combobox", { name: "Reviewed evidence" }).selectOption(rtbEvidence.document.id);
    await page.getByRole("checkbox", { name: /I checked that the residential tenancy rules apply/u }).check();
    for (const [index, document] of evidence.entries()) {
      await tenant.getByLabel("Receipt date").fill(document.date);
      await tenant.getByRole("combobox", { name: "Reviewed evidence" }).selectOption(document.id);
      const preview = await waitForOperation(page, "managed_tenancy.rtb.deadline.preview", () => page.getByRole("button", { name: "Review deadline" }).click());
      expect(preview.status(), await preview.text()).toBe(200);
      const deadline = index === 0 ? "2026-09-13" : "2026-09-21";
      const outcome = index === 0 ? "The RTB received the copy after the recorded deadline." : "The RTB received the copy within the recorded window.";
      const receiptOutcome = `RTB receipt date 2026-09-14. ${outcome}`;
      await browserExpect(page.getByRole("heading", { name: `RTB copy deadline · ${deadline}` })).toBeVisible();
      await browserExpect(page.getByText(receiptOutcome, { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Save deadline draft" }).click();
      await browserExpect(page.getByText("Deadline draft saved.")).toBeVisible();
      await browserExpect(page.getByRole("listitem").filter({ hasText: `RTB copy deadline · ${deadline}` })
        .getByText(receiptOutcome, { exact: true })).toBeVisible();
    }
    await browserExpect(page.getByRole("listitem").filter({ hasText: "RTB copy deadline · 2026-09" })).toHaveCount(2);
    await page.getByText("File reviewed receipt evidence", { exact: true }).click();
    const registrationPdf = await syntheticAgreement("registration-confirmation.pdf", "Synthetic RTB filing 2026-09-12, received 2026-09-13.");
    await page.getByLabel("Receipt evidence PDF").setInputFiles(registrationPdf);
    await page.getByRole("checkbox", { name: /document proves receipt/u }).check();
    await page.getByRole("button", { name: "File restricted evidence" }).click();
    await page.getByText("Track RTB registration", { exact: true }).click();
    await page.getByLabel("Verified RTB due date").fill("2026-09-30");
    await page.getByRole("checkbox", { name: /I verified this registration cycle/u }).check();
    await page.getByRole("button", { name: "Track registration cycle" }).click();
    await browserExpect(page.getByText("Initial registration", { exact: true })).toBeVisible();
    await page.getByText("Record RTB registration receipt", { exact: true }).click();
    await page.getByLabel("Filed date").fill("2026-09-12");
    await page.getByLabel("Confirmation received date").fill("2026-09-13");
    await page.getByLabel("RTB registration reference").fill("RT-QUALIFICATION-LOCAL");
    await page.getByRole("combobox", { name: "Reviewed registration evidence" }).selectOption({ label: registrationPdf.name });
    await page.getByRole("checkbox", { name: /evidence identifies this registration cycle/u }).check();
    await page.getByRole("button", { name: "Save registration receipt" }).click();
    await browserExpect(page.getByText("Filed 2026-09-12 · RT-QUALIFICATION-LOCAL")).toBeVisible();
    await page.getByText("Prepare a rent review", { exact: true }).click();
    await page.getByLabel("Proposed rent per period (€)").fill("1615.00");
    const future = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
    await page.getByLabel("Planned date of service").fill(future(7));
    await page.getByLabel("Proposed effective date").fill(future(100));
    await page.getByRole("combobox", { name: "Reason for manual review" }).selectOption("uncertain_history");
    await page.getByRole("button", { name: "Review draft" }).click();
    await browserExpect(page.getByRole("heading", { name: "Draft requires manual review" })).toBeVisible();
    await page.getByRole("button", { name: "Save rent review draft" }).click();
    await browserExpect(page.getByText("Rent review draft saved.")).toBeVisible();
    await page.getByText("Record end of occupation", { exact: true }).click();
    await page.getByText("File reviewed check-out evidence", { exact: true }).click();
    const handback = await syntheticAgreement("check-out.pdf", "Synthetic tenant check-out dated 2026-11-30");
    await page.getByLabel("Check-out evidence PDF").setInputFiles(handback);
    await page.getByRole("checkbox", { name: /document supports the date occupation ended/u }).check();
    await page.getByRole("button", { name: "File check-out evidence" }).click();
    await page.getByLabel("Last day occupied").fill("2026-11-30");
    await page.getByRole("combobox", { name: "Recorded outcome" }).selectOption("documented_check_out");
    await page.getByLabel("Evidence received on").fill("2026-11-30");
    await page.getByRole("combobox", { name: "Reviewed check-out evidence" }).selectOption({ label: handback.name });
    await page.getByRole("checkbox", { name: /I verified that occupation ended/u }).check();
    await page.getByRole("button", { name: "Save occupation end" }).click();
    await browserExpect(page.getByText(/Occupation ended on 2026-11-30/u)).toBeVisible();
    await page.getByText("Deposit disputes", { exact: true }).click();
    await page.getByText("File reviewed deposit dispute evidence", { exact: true }).click();
    const disputePdf = await syntheticAgreement("deposit-dispute.pdf", "Synthetic EUR 800.00 deposit refund dispute");
    await page.getByLabel("Deposit dispute evidence PDF").setInputFiles(disputePdf);
    await page.getByRole("checkbox", { name: /I verified the evidence for this dispute/u }).check();
    const filedEvidenceResponse = await waitForOperation(page, "document.create",
      () => page.getByRole("button", { name: "File deposit dispute evidence" }).click());
    expect(filedEvidenceResponse.status(), await filedEvidenceResponse.text()).toBe(200);
    await browserExpect(page.getByText("Loading deposit disputes…")).toHaveCount(0);
    await page.getByText("Record a deposit dispute", { exact: true }).click();
    const dispute = page.getByRole("form", { name: "Record a deposit dispute", exact: true });
    await dispute.getByLabel("Dispute raised on").fill("2026-11-30");
    await dispute.getByLabel("Disputed amount (€)").fill("800.00");
    await dispute.getByRole("combobox", { name: "Reason", exact: true }).selectOption("refund_disputed");
    await dispute.getByLabel("Evidence received on").fill("2026-11-30");
    await dispute.getByRole("combobox", { name: "Reviewed dispute evidence" }).selectOption({ label: disputePdf.name });
    await dispute.getByRole("checkbox", { name: /checked the date, amount and evidence/u }).check();
    await dispute.getByRole("button", { name: "Save deposit dispute" }).click();
    await browserExpect(page.getByRole("heading", { name: "€800.00 · Open" })).toBeVisible();
    const refreshedCases = casesResponse();
    const updatedToday = await openOfficePanel(context, primaryAgency, "#today");
    const dueResponse = await refreshedCases;
    expect(dueResponse.status(), await dueResponse.text()).toBe(200);
    expect((await dueResponse.json() as { result: { cases: { tenancyId: string }[] } }).result.cases.some(item => item.tenancyId === active.id)).toBe(false);
    await browserExpect(updatedToday.getByRole("link", { name: /Inspection · 28 Qualification Row/u })).toHaveCount(0);
  } finally {
    await context.close();
  }
}
