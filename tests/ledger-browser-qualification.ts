import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect as browserExpect, type BrowserContext, type Frame } from "@playwright/test";
import { expect } from "vitest";
import { waitForOperation } from "./mandate-browser-qualification.js";

interface Fixture {
  readonly primaryAgency: string;
  readonly primaryUser: string;
  readonly openingReviewer: string;
  readonly openingReviewerWorkspace: string;
  readonly landlordId: string;
  readonly authenticatedContext: (userId: string) => Promise<BrowserContext>;
  readonly openOfficePanel: (context: BrowserContext, organisation: string, hash: string, workspace?: string) => Promise<Frame>;
  readonly seedOperation: <T = unknown>(name: string, input: unknown, key?: string) => Promise<T>;
  readonly syntheticAgreement: (filename: string, label: string) => Promise<{ name: string; mimeType: string; buffer: Buffer }>;
  readonly seedCommencedLetting: (input: { reference: string; address: string; rent: number; deposit: number; commencement: string;
    key: string; statementWithoutDeductions?: boolean }) => Promise<{
    mandate: { id: string; revision: number }; letting: { id: string; revision: number }; commencement: string;
  }>;
}

interface StatementRowInput {
  readonly transactionDate: string;
  readonly description: string;
  readonly creditCents?: number;
  readonly debitCents?: number;
  readonly runningBalanceCents: number;
}

async function importReviewedStatement({ seedOperation, syntheticAgreement }: Pick<Fixture, "seedOperation" | "syntheticAgreement">,
  ledgerRevision: () => Promise<number>, input: {
    readonly key: string; readonly accountId: string; readonly periodStart: string; readonly periodEnd: string;
    readonly openingBalanceCents: number; readonly closingBalanceCents: number; readonly rows: readonly StatementRowInput[];
  }) {
  const pdf = await syntheticAgreement(`${input.key}.pdf`, `Synthetic complete client-bank statement ${input.periodStart} to ${input.periodEnd}`);
  const { document } = await seedOperation<{ document: { id: string; digest: string } }>("document.create", {
    ownerKind: "bank_account", ownerId: input.accountId, classification: "statement", source: "Local reconciliation qualification",
    verificationStatus: "reviewed", accessLevel: "accounting", filename: pdf.name, contentType: pdf.mimeType,
    contentBase64: pdf.buffer.toString("base64"),
  }, `${input.key}-document`);
  const period = { periodStart: input.periodStart, periodEnd: input.periodEnd, completeStatement: true,
    openingBalanceCents: input.openingBalanceCents, closingBalanceCents: input.closingBalanceCents };
  const { importId } = await seedOperation<{ importId: string }>("ledger.statement.import", {
    ...period, expectedRevision: await ledgerRevision(), bankAccountId: input.accountId,
    documentId: document.id, digest: document.digest, kind: "pdf", sourceRef: pdf.name, rows: input.rows,
  }, `${input.key}-import`);
  const queue = await seedOperation<{ imports: Array<{ rows: Array<{ id: string }> }> }>("ledger.statement.review_queue", { importId });
  const reviewedRows = queue.imports[0]?.rows ?? [];
  const attestation = { ...period, importId, expectedRevision: await ledgerRevision(), reason: "Matched the complete bank statement.",
    rows: input.rows.map((row, index) => ({ ...row, rowId: reviewedRows[index]?.id, sourceOrdinal: index })) };
  const attest = await seedOperation<{ proposalId: string }>("ledger.statement.correct", attestation, `${input.key}-propose-attest`);
  await seedOperation("ledger.statement.correct", { ...attestation, proposalId: attest.proposalId }, `${input.key}-attest`);
  const approval = { expectedRevision: await ledgerRevision(), importId, decision: "approved" };
  const approve = await seedOperation<{ proposalId: string }>("ledger.statement.review", approval, `${input.key}-propose-approval`);
  await seedOperation("ledger.statement.review", { ...approval, proposalId: approve.proposalId }, `${input.key}-approval`);
  return { importId, rows: reviewedRows };
}

async function qualifyLedgerOpening({ primaryAgency, primaryUser, openingReviewer, openingReviewerWorkspace, landlordId,
  authenticatedContext, openOfficePanel, seedOperation, syntheticAgreement }: Fixture) {
  const accountId = "qualification-client-bank";
  const matterId = "qualification-client-matter";
  const ledgerRevision = () => seedOperation<{ revision: number }>("ledger.status", {}).then(result => result.revision);
  const bankPdf = await syntheticAgreement("client-bank.pdf", "Synthetic client bank statement, opening EUR 10000.00");
  const matterPdf = await syntheticAgreement("client-ledger.pdf", "Synthetic client ledger, opening EUR 10000.00");
  const preparer = await authenticatedContext(primaryUser);
  const reviewer = await authenticatedContext(openingReviewer);
  try {
    const ownerPage = await openOfficePanel(preparer, primaryAgency, "#properties/tenancies");
    await ownerPage.getByText("Set up bank accounts and client matters", { exact: true }).click();
    await ownerPage.getByLabel("Account reference", { exact: true }).fill(accountId);
    await ownerPage.getByLabel("Account name", { exact: true }).fill("Qualification client bank");
    await ownerPage.getByLabel("Account type").selectOption("client");
    await ownerPage.getByLabel("Verified opening balance (€)").fill("10000.00");
    await ownerPage.getByRole("checkbox", { name: /verified the account details/u }).check();
    const savedBank = await waitForOperation(ownerPage, "ledger.bank_account.add", () => ownerPage.getByRole("button", { name: "Save bank account" }).click());
    expect(savedBank.status(), await savedBank.text()).toBe(200);
    await browserExpect(ownerPage.getByText("Bank account saved", { exact: false })).toBeVisible();
    await ownerPage.getByLabel("Matter reference", { exact: true }).fill(matterId);
    await ownerPage.getByLabel("Find client").fill("Synthetic Landlord");
    await ownerPage.getByRole("button", { name: "Search People" }).click();
    await ownerPage.getByRole("button", { name: /Synthetic Landlord/u }).click();
    await ownerPage.getByLabel("Expected receipt (€)").fill("10000.00");
    await ownerPage.getByLabel("Reviewed entitlement source").fill("Reviewed synthetic opening ledger");
    const savedMatter = await waitForOperation(ownerPage, "ledger.matter.add", () => ownerPage.getByRole("button", { name: "Save client matter" }).click());
    expect(savedMatter.status(), await savedMatter.text()).toBe(200);
    expect(await seedOperation("ledger.matter.balance", { matterId })).toMatchObject({ matter: { party_id: landlordId } });
    await ownerPage.getByText("File reviewed opening evidence", { exact: true }).click();
    async function evidence(ownerKind: string, ownerId: string, pdf: typeof bankPdf) {
      await ownerPage.getByLabel("Evidence belongs to").selectOption(ownerKind);
      if (ownerKind === "bank_account") await ownerPage.getByLabel("Opening evidence bank account").selectOption(ownerId);
      else await ownerPage.getByLabel("Opening evidence matter reference").fill(ownerId);
      await ownerPage.getByLabel("Opening evidence PDF file").setInputFiles(pdf);
      await ownerPage.getByRole("checkbox", { name: /verified this PDF against the official books/u }).check();
      const savedEvidence = await waitForOperation(ownerPage, "document.create", () => ownerPage.getByRole("button", { name: "File opening evidence" }).click());
      expect(savedEvidence.status(), await savedEvidence.text()).toBe(200);
      const reference = ownerPage.getByLabel("Opening manifest evidence reference");
      await browserExpect(reference).toBeVisible();
      return JSON.parse(await reference.inputValue()) as Record<string, unknown>;
    }
    const manifest = { effectiveDate: "2026-11-01",
      evidence: [await evidence("bank_account", accountId, bankPdf)],
      allocations: [{ kind: "matter", bankAccountId: accountId, matterId, amountCents: 1_000_000,
        evidence: [await evidence("client_matter", matterId, matterPdf)] }],
    };
    await ownerPage.getByText("Review ledger opening balances", { exact: true }).click();
    await ownerPage.getByLabel("Reconciled opening manifest").setInputFiles({
      name: "opening.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(manifest)),
    });
    const prepared = await waitForOperation(ownerPage, "ledger.opening.prepare", () => ownerPage.getByRole("button", { name: "Prepare opening batch" }).click());
    expect(prepared.status(), await prepared.text()).toBe(200);
    await browserExpect(ownerPage.getByText("A different administrator must approve this batch.")).toBeVisible();
    await browserExpect(ownerPage.getByRole("button", { name: "Approve opening batch" })).toHaveCount(0);

    const reviewerPage = await openOfficePanel(reviewer, primaryAgency, "#properties/tenancies", openingReviewerWorkspace);
    await reviewerPage.getByText("Review ledger opening balances", { exact: true }).click();
    await browserExpect(reviewerPage.getByText("Qualification client bank · €10,000.00", { exact: true })).toBeVisible();
    const [download] = await Promise.all([
      reviewerPage.page().waitForEvent("download"), reviewerPage.getByRole("button", { name: "client-bank.pdf · version 1" }).click(),
    ]);
    expect(download.suggestedFilename()).toBe(bankPdf.name);
    const path = await download.path();
    expect(await readFile(path!)).toEqual(bankPdf.buffer);
    await reviewerPage.getByRole("checkbox", { name: /official books/u }).check();
    await reviewerPage.getByLabel("Review note").fill("The official client ledger agrees with the opening bank position.");
    const approved = await waitForOperation(reviewerPage, "ledger.opening.approve", () => reviewerPage.getByRole("button", { name: "Approve opening batch" }).click());
    expect(approved.status(), await approved.text()).toBe(200);
    await reviewerPage.getByRole("button", { name: "Review ledger activation" }).click();
    const activated = await waitForOperation(reviewerPage, "ledger.activate", () => reviewerPage.getByRole("button", { name: "Confirm ledger activation" }).click());
    expect(activated.status(), await activated.text()).toBe(200);
    await browserExpect(reviewerPage.getByText("Supporting ledger is active.")).toBeVisible();
    expect(await seedOperation("ledger.matter.balance", { matterId })).toMatchObject({ balanceCents: 1_000_000 });
  } finally {
    await Promise.all([preparer.close(), reviewer.close()]);
  }
  return { accountId, matterId, ledgerRevision };
}

export async function qualifyLedgerMonthEnd(fixture: Fixture) {
  const { primaryAgency, primaryUser, openingReviewer, openingReviewerWorkspace, authenticatedContext, openOfficePanel,
    seedOperation, syntheticAgreement, seedCommencedLetting } = fixture;
  const { accountId, matterId, ledgerRevision } = await qualifyLedgerOpening(fixture);
  const { mandate, letting, commencement } = await seedCommencedLetting({
    reference: "QUAL-CRM-LEDGER", address: "9 Reconciliation Court", rent: 120_000, deposit: 80_000,
    commencement: "2026-11-30", key: "browser-reconcile", statementWithoutDeductions: true,
  });
  const draft = await seedOperation<{ id: string; revision: number }>("managed_tenancy.draft", {
    transactionId: letting.id, expectedTransactionRevision: letting.revision, mandateId: mandate.id,
    expectedMandateRevision: mandate.revision, collectionMode: "agency_managed",
  }, "browser-reconcile-draft");
  const tenancy = await seedOperation<{ id: string; revision: number }>("managed_tenancy.activate", {
    id: draft.id, expectedRevision: draft.revision,
    authorityDeclaration: "I verified that the signed landlord mandate authorises ongoing management and the selected rent collection arrangement.",
  }, "browser-reconcile-tenancy");
  await seedOperation("managed_tenancy.rent_charges.generate", {
    tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision, firstFullPeriodStart: commencement, openingProrationCents: null,
    fullPeriodCount: 1, dueTiming: "period_start", contractEndExclusive: null,
    reviewDeclaration: "I reviewed the rent periods, opening proration, due dates and coverage against the signed tenancy terms.",
  }, "browser-reconcile-charge");
  const pdf = await syntheticAgreement("november-client-bank.pdf", "EUR 10000 opening + EUR 2000 transfer = EUR 12000 closing");
  const period = { periodStart: "2026-11-01", periodEnd: commencement, completeStatement: true,
    openingBalanceCents: 1_000_000, closingBalanceCents: 1_200_000 };
  const row = { transactionDate: commencement, description: "Tenant payment", creditCents: 200_000, runningBalanceCents: 1_200_000 };
  const context = await authenticatedContext(primaryUser);
  try {
    const bankPage = await openOfficePanel(context, primaryAgency, "#properties/tenancies");
    await bankPage.getByText("Import and review a bank statement", { exact: true }).click();
    await bankPage.getByLabel("Statement bank account").selectOption(accountId);
    await bankPage.getByLabel("Bank statement PDF").setInputFiles(pdf);
    const filed = await waitForOperation(bankPage, "document.create", () => bankPage.getByRole("button", { name: "File bank statement" }).click());
    expect(filed.status(), await filed.text()).toBe(200);
    await bankPage.getByLabel("Source statement").selectOption({ label: pdf.name });
    await bankPage.getByLabel("Statement rows JSON").setInputFiles({
      name: "initial-transcription.json", mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ ...period, rows: [{ ...row, description: "Incorrect transaction description" }] })),
    });
    const imported = await waitForOperation(bankPage, "ledger.statement.import", () => bankPage.getByRole("button", { name: "Import rows for review" }).click());
    expect(imported.status(), await imported.text()).toBe(200);
    const { importId } = (await imported.json() as { result: { importId: string } }).result;
    await browserExpect(bankPage.getByRole("cell", { name: "Incorrect transaction description" })).toBeVisible();
    const decision = bankPage.getByRole("combobox", { name: "Review decision" });
    const compared = bankPage.getByRole("checkbox", { name: /all rows against the bank PDF/u });
    const proposeReview = bankPage.getByRole("button", { name: "Review decision" });
    const confirmReview = bankPage.getByRole("button", { name: "Confirm statement review" });
    await decision.selectOption("rejected");
    await bankPage.getByLabel("Review note").fill("Description differs from the original.");
    await compared.check();
    await proposeReview.click();
    const rejected = await waitForOperation(bankPage, "ledger.statement.review", () => confirmReview.click());
    expect(rejected.status(), await rejected.text()).toBe(200);
    await bankPage.getByLabel("Reason for reopening").fill("Correct the description using the original PDF.");
    await bankPage.getByRole("button", { name: "Reopen for correction" }).click();
    const reopened = await waitForOperation(bankPage, "ledger.statement.reopen_rejected", () => bankPage.getByRole("button", { name: "Confirm reopening" }).click());
    expect(reopened.status(), await reopened.text()).toBe(200);
    const [download] = await Promise.all([bankPage.page().waitForEvent("download"),
      bankPage.getByRole("button", { name: "Download correction manifest" }).click()]);
    const template = JSON.parse(await readFile((await download.path())!, "utf8")) as { importId: string; rows: Array<Record<string, unknown>> };
    expect(template.importId).toBe(importId);
    const rowId = String(template.rows[0]?.["rowId"] ?? "");
    expect(rowId).not.toBe("");
    await bankPage.getByLabel("Corrected rows JSON").setInputFiles({ name: "corrected-transcription.json", mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ ...template, rows: [{ ...template.rows[0], description: row.description }] })),
    });
    await browserExpect(bankPage.getByRole("cell", { name: row.description, exact: true })).toBeVisible();
    await decision.selectOption("approved");
    await bankPage.getByLabel("Review note").fill("Matched the complete statement.");
    await compared.check();
    await proposeReview.click();
    const attested = await waitForOperation(bankPage, "ledger.statement.correct", () => bankPage.getByRole("button", { name: "Confirm statement attestation" }).click());
    expect(attested.status(), await attested.text()).toBe(200);
    await browserExpect(bankPage.getByRole("option", { name: "Approve all attested rows" })).toBeAttached();
    await decision.selectOption("approved");
    await compared.check();
    await proposeReview.click();
    const approved = await waitForOperation(bankPage, "ledger.statement.review", () => confirmReview.click());
    expect(approved.status(), await approved.text()).toBe(200);
    await bankPage.getByText("Hold a client receipt pending allocation", { exact: true }).click();
    await bankPage.getByLabel("Approved client statement").selectOption(importId);
    await bankPage.getByLabel("Client credit to hold").selectOption(rowId);
    await bankPage.getByLabel("Why allocation is pending").fill("Bank receipt identified before confirming the charge allocation.");
    await bankPage.getByRole("button", { name: "Review client receipt hold" }).click();
    const held = await waitForOperation(bankPage, "ledger.client_receipt.safeguard",
      () => bankPage.getByRole("button", { name: "Record unallocated client money" }).click());
    expect(held.status(), await held.text()).toBe(200);
    await browserExpect(bankPage.getByText("The receipt is now held as unallocated client money.")).toBeVisible();
    expect(await seedOperation("ledger.matter.balance", { matterId })).toMatchObject({ balanceCents: 1_000_000 });
    await bankPage.page().close();
    const page = await openOfficePanel(context, primaryAgency, `#properties/tenancies/${primaryAgency}/${tenancy.id}`);
    await page.getByText("Allocate a rent receipt", { exact: true }).click();
    await page.getByLabel("Reviewed client bank statement").selectOption(importId);
    await page.getByLabel("Approved receipt").selectOption(rowId);
    await page.getByText("Protect the €800.00 tenancy deposit", { exact: true }).click();
    const depositProof = await syntheticAgreement("deposit-evidence.pdf", "The transfer includes the agreed EUR 800 tenancy deposit.");
    await page.getByLabel("Deposit evidence PDF").setInputFiles(depositProof);
    await page.getByRole("checkbox", { name: /evidence identifies the deposit/u }).check();
    await page.getByRole("button", { name: "File deposit evidence" }).click();
    await page.getByRole("combobox", { name: "Reviewed deposit evidence" }).selectOption({ label: depositProof.name });
    await page.getByLabel("Landlord client matter").selectOption(matterId);
    await page.getByLabel("Allocate from oldest through").selectOption({ index: 1 });
    await page.getByLabel("Date entitlement was confirmed").fill(commencement);
    await page.getByRole("button", { name: "Review receipt allocation" }).click();
    await browserExpect(page.getByText("This allocates cash already in the client bank account.")).toBeVisible();
    await browserExpect(page.getByText("Protected tenancy deposit: €800.00")).toBeVisible();
    await browserExpect(page.getByText("Unallocated client money: €0.00")).toBeVisible();
    const receiptResponse = await waitForOperation(page, "ledger.rent_receipt.post",
      () => page.getByRole("button", { name: "Post reviewed receipt" }).click());
    expect(receiptResponse.status(), await receiptResponse.text()).toBe(200);
    const receipt = (await receiptResponse.json() as { result: { journalId: string } }).result;
    await browserExpect(page.getByText("Rent receipt recorded.")).toBeVisible();
    await page.getByRole("link", { name: "Back to tenancies" }).click();
    await page.getByText("Reconcile a client bank account", { exact: true }).click();
    await page.getByLabel("Reviewed statement period").selectOption(importId);
    await page.getByText("Record bank timing items", { exact: true }).click();
    const timingPdf = await syntheticAgreement("timing-review.pdf", "Synthetic EUR 1.00 timing item for a reconciliation rehearsal");
    await page.getByLabel("Timing evidence PDF").setInputFiles(timingPdf);
    await page.getByRole("checkbox", { name: /verified the PDF and its relationship/u }).check();
    const timingEvidence = await waitForOperation(page, "document.create", () => page.getByRole("button", { name: "File timing evidence" }).click());
    expect(timingEvidence.status(), await timingEvidence.text()).toBe(200);
    await page.getByLabel("Reviewed timing evidence").selectOption({ label: timingPdf.name });
    await page.getByLabel("Timing item description").fill("Rehearse a reviewed timing item before the clean close");
    await page.getByLabel("Signed timing amount (€)").fill("1.00");
    await page.getByRole("button", { name: "Add timing item" }).click();
    const reviewedTiming = await waitForOperation(page, "ledger.reconciliation.create", () => page.getByRole("button", { name: "Calculate reconciliation" }).click());
    expect(reviewedTiming.status(), await reviewedTiming.text()).toBe(200);
    expect((await reviewedTiming.json() as { result: unknown }).result).toMatchObject({
      clientControlBalanceCents: 1_200_000, cashBookBalanceCents: 1_200_000, timingItemsCents: 100,
      timingItems: [{ amountCents: 100, evidence: [{ sourceRef: timingPdf.name, documentVersion: 1, verified: true }] }],
    });
    await browserExpect(page.getByText("Explained timing items")).toBeVisible();
    await page.getByRole("button", { name: "Reload statements" }).click();
    await page.getByLabel("Reviewed statement period").selectOption(importId);
    const reconciliationResponse = await waitForOperation(page, "ledger.reconciliation.create",
      () => page.getByRole("button", { name: "Calculate reconciliation" }).click());
    expect(reconciliationResponse.status(), await reconciliationResponse.text()).toBe(200);
    const firstReconciliation = (await reconciliationResponse.json() as { result: { reconciliationId: string } }).result;
    await browserExpect(page.getByRole("heading", { name: "Reconciliation complete" })).toBeVisible();
    await browserExpect(page.getByText("€12,000.00", { exact: true })).toHaveCount(3);
    await browserExpect(page.getByText("€0.00", { exact: true })).toBeVisible();
    expect(await seedOperation("ledger.matter.balance", { matterId })).toMatchObject({ balanceCents: 1_200_000 });
    await expect(seedOperation("ledger.journal.reverse", { expectedRevision: await ledgerRevision(), journalId: receipt.journalId,
      reason: "Attempt a generic reversal of the reconciled safeguarded receipt." }, "browser-block-reconciled-reversal"))
      .rejects.toThrow(/safeguarded client receipt requires an exact reviewed bank return/u);
    const exported = await waitForOperation(page, "ledger.reconciliation.export", () => page.getByRole("button", { name: "Prepare supporting reports" }).click());
    expect(exported.status(), await exported.text()).toBe(200);
    expect(await exported.json()).toMatchObject({ result: { pdfDocumentId: expect.any(String), csvDocumentId: expect.any(String) } });
    for (const kind of ["PDF", "CSV"]) {
      const [report] = await Promise.all([page.page().waitForEvent("download"),
        page.getByRole("button", { name: `Download ${kind}` }).click()]);
      expect(report.suggestedFilename()).toMatch(new RegExp(`^reconciliation-.*\\.${kind.toLowerCase()}$`));
    }

    const openTenancy = async () => {
      await page.evaluate(`location.hash = ${JSON.stringify(`#properties/tenancies/${primaryAgency}/${tenancy.id}`)}`);
      await browserExpect(page.getByText("Release a landlord statement", { exact: true })).toBeVisible();
    };
    const statementValue = (section: ReturnType<Frame["locator"]>, label: string) =>
      section.locator("dt", { hasText: label }).locator("xpath=following-sibling::dd[1]");
    await openTenancy();
    await page.getByText("Release a landlord statement", { exact: true }).click();
    await page.getByLabel("Landlord client matter").last().selectOption(matterId);
    await page.getByLabel("Completed reconciliation").selectOption(firstReconciliation.reconciliationId);
    await page.getByRole("checkbox", { name: /sole landlord ownership/u }).check();
    const originalPreviewResponse = await waitForOperation(page, "landlord_statement.preview",
      () => page.getByRole("button", { name: "Preview landlord statement" }).click());
    expect(originalPreviewResponse.status(), await originalPreviewResponse.text()).toBe(200);
    const originalPreview = page.getByRole("heading", { name: "Statement preview" }).locator("..");
    await browserExpect(statementValue(originalPreview, "Rent received and allocated")).toHaveText("€1,200.00");
    await browserExpect(statementValue(originalPreview, "Protected tenancy deposit")).toHaveText("€800.00");
    await browserExpect(statementValue(originalPreview, "Rent paid externally to landlord")).toHaveText("€0.00");
    await browserExpect(statementValue(originalPreview, "Rent still distributable")).toHaveText("€1,200.00");
    await browserExpect(statementValue(originalPreview, "Client-level closing balance")).toHaveText("€12,000.00");
    const originalReleaseResponse = await waitForOperation(page, "landlord_statement.release",
      () => page.getByRole("button", { name: "Release frozen statement" }).click());
    expect(originalReleaseResponse.status(), await originalReleaseResponse.text()).toBe(200);
    const originalRelease = (await originalReleaseResponse.json() as { result: {
      document: { id: string; filename: string }; statement: { totals: Record<string, number> };
    } }).result;
    expect(originalRelease.statement.totals).toMatchObject({ netRentAllocatedCents: 120_000,
      protectedDepositBalanceCents: 80_000, netRentDistributedCents: 0,
      distributableRentCents: 120_000, closingBalanceCents: 1_200_000 });

    expect(await seedOperation("ledger.rent_distribution.options", {
      tenancyId: tenancy.id, expectedTenancyRevision: tenancy.revision,
    })).toMatchObject({ matters: [{ id: matterId }], bankAccounts: [{ id: accountId }] });

    const distribution = page.locator("details").filter({ has: page.locator("summary", { hasText: "Approve and record a rent distribution" }) });
    const distributionOptionsResponse = await waitForOperation(page, "ledger.rent_distribution.options",
      () => distribution.locator("summary").click());
    expect(distributionOptionsResponse.status(), await distributionOptionsResponse.text()).toBe(200);
    await browserExpect(distribution).toContainText("DSH records the approval and an external bank payment.");
    await distribution.getByLabel("Landlord client matter").selectOption(matterId);
    await distribution.getByLabel("Client bank account").selectOption(accountId);
    await distribution.getByLabel("Reviewed management authority").selectOption({ index: 1 });
    const preparedResponse = await waitForOperation(page, "ledger.rent_distribution.prepare",
      () => distribution.getByRole("button", { name: "Prepare distribution" }).click());
    expect(preparedResponse.status(), await preparedResponse.text()).toBe(200);
    const preparedDistribution = (await preparedResponse.json() as {
      result: { proposalId: string; preview: { amountCents: number }; bankPaymentInitiated: boolean };
    }).result;
    expect(preparedDistribution).toMatchObject({ preview: { amountCents: 120_000 }, bankPaymentInitiated: false });

    const reviewerContext = await authenticatedContext(openingReviewer);
    try {
      const reviewerPage = await openOfficePanel(reviewerContext, primaryAgency,
        `#properties/tenancies/${primaryAgency}/${tenancy.id}`, openingReviewerWorkspace);
      const approvalOptions = await waitForOperation(reviewerPage, "ledger.rent_distribution.options",
        () => reviewerPage.getByText("Approve and record a rent distribution", { exact: true }).click());
      expect(approvalOptions.status(), await approvalOptions.text()).toBe(200);
      expect((await approvalOptions.json() as { result: unknown }).result).toMatchObject({
        approvalProposals: [{ proposalId: preparedDistribution.proposalId, amountCents: 120_000 }],
      });
      await reviewerPage.getByLabel("Prepared distribution").selectOption(preparedDistribution.proposalId);
      await reviewerPage.getByLabel("Approval reason").fill("Verified the exact gross-rent distribution and protected-deposit exclusion.");
      const approvedResponse = await waitForOperation(reviewerPage, "ledger.rent_distribution.approve",
        () => reviewerPage.getByRole("button", { name: "Approve exact distribution" }).click());
      expect(approvedResponse.status(), await approvedResponse.text()).toBe(200);
      expect((await approvedResponse.json() as { result: { distribution: { amountCents: number }; bankPaymentInitiated: boolean } }).result)
        .toMatchObject({ distribution: { amountCents: 120_000 }, bankPaymentInitiated: false });
    } finally {
      await reviewerContext.close();
    }

    // CRM dates approval at execution time. Use the UTC date after approval
    // for the synthetic bank movement and its statement evidence.
    const paymentDate = new Date().toISOString().slice(0, 10);
    const distributionRows: StatementRowInput[] = [
      { transactionDate: paymentDate, description: "External landlord payment", debitCents: 120_000, runningBalanceCents: 1_080_000 },
      { transactionDate: paymentDate, description: "Returned external landlord payment", creditCents: 120_000, runningBalanceCents: 1_200_000 },
      { transactionDate: paymentDate, description: "Returned tenant receipt", debitCents: 200_000, runningBalanceCents: 1_000_000 },
    ];
    const distributedStatement = await importReviewedStatement({ seedOperation, syntheticAgreement }, ledgerRevision, {
      key: "browser-distributed-statement", accountId, periodStart: "2026-12-01", periodEnd: paymentDate,
      openingBalanceCents: 1_200_000, closingBalanceCents: 1_000_000, rows: distributionRows,
    });

    await page.getByText("Approve and record a rent distribution", { exact: true }).click();
    await page.getByText("Approve and record a rent distribution", { exact: true }).click();
    const refreshedDistribution = page.getByText("Approve and record a rent distribution", { exact: true }).locator("..");
    const paymentProof = await syntheticAgreement("external-landlord-payment.pdf", "Synthetic external landlord payment EUR 1200.00");
    await refreshedDistribution.getByLabel("Approved matter").selectOption({ index: 1 });
    await refreshedDistribution.getByLabel("Bank confirmation PDF").setInputFiles(paymentProof);
    await refreshedDistribution.getByRole("checkbox", { name: /external payment already executed/u }).check();
    const evidenceResponse = await waitForOperation(page, "document.create",
      () => refreshedDistribution.getByRole("button", { name: "File payment confirmation" }).click());
    expect(evidenceResponse.status(), await evidenceResponse.text()).toBe(200);
    await page.getByText("Approve and record a rent distribution", { exact: true }).click();
    await page.getByText("Approve and record a rent distribution", { exact: true }).click();
    const paymentWorkflow = page.getByText("Approve and record a rent distribution", { exact: true }).locator("..");
    await paymentWorkflow.getByLabel("Approved distribution").selectOption({ index: 1 });
    await paymentWorkflow.getByLabel("Payment date").fill(paymentDate);
    await paymentWorkflow.getByLabel("External bank reference").fill("BANK-PAYMENT-1200");
    await paymentWorkflow.getByLabel("Reviewed payment confirmation").selectOption({ label: paymentProof.name });
    const paymentResponse = await waitForOperation(page, "ledger.rent_distribution.payment.record",
      () => paymentWorkflow.getByRole("button", { name: "Record external payment" }).click());
    expect(paymentResponse.status(), await paymentResponse.text()).toBe(200);
    const payment = (await paymentResponse.json() as { result: { journalId: string; amountCents: number; bankPaymentInitiated: boolean } }).result;
    expect(payment).toMatchObject({ amountCents: 120_000, bankPaymentInitiated: false });
    await paymentWorkflow.getByLabel("Recorded payment").selectOption(payment.journalId);
    await paymentWorkflow.getByLabel("Reviewed statement").selectOption(distributedStatement.importId);
    await paymentWorkflow.getByLabel("Approved debit").selectOption(distributedStatement.rows[0]!.id);
    const reconcilePreviewResponse = await waitForOperation(page, "ledger.rent_distribution.payment.reconcile",
      () => paymentWorkflow.getByRole("button", { name: "Review statement match" }).click());
    expect(reconcilePreviewResponse.status(), await reconcilePreviewResponse.text()).toBe(200);
    const reconcileConfirmResponse = await waitForOperation(page, "ledger.rent_distribution.payment.reconcile",
      () => paymentWorkflow.getByRole("button", { name: "Confirm statement match" }).click());
    expect(reconcileConfirmResponse.status(), await reconcileConfirmResponse.text()).toBe(200);

    const returns = page.getByText("Record a bank return", { exact: true }).locator("..");
    await returns.locator("summary").click();
    const original = returns.getByLabel("Original bank movement");
    await original.selectOption(receipt.journalId);
    await browserExpect(returns.getByText(/Return the related rent distribution before returning this receipt/u)).toBeVisible();
    async function recordReturn(kind: "rent_distribution" | "rent_receipt", journalId: string, rowId: string, reason: string, cents: number) {
      await original.selectOption(journalId);
      await returns.getByLabel("Later approved bank row").selectOption(rowId);
      await returns.getByLabel("Reason for return").fill(reason);
      const proposal = await waitForOperation(page, `ledger.${kind}.return`, () => returns.getByRole("button", { name: "Review bank return" }).click());
      expect(proposal.status(), await proposal.text()).toBe(200);
      expect((await proposal.json() as { result: unknown }).result).toMatchObject({
        preview: { amountCents: cents, transactionDate: paymentDate, externalMovementInitiated: false },
      });
      await browserExpect(returns.getByRole("heading", { name: "Return preview" })).toBeVisible();
      const confirmed = await waitForOperation(page, `ledger.${kind}.return`, () => returns.getByRole("button", { name: "Record reviewed bank return" }).click());
      expect(confirmed.status(), await confirmed.text()).toBe(200);
      const bankReturn = (await confirmed.json() as { result: { reversalJournalId: string; externalMovementInitiated: boolean } }).result;
      expect(bankReturn).toMatchObject({
        reversalJournalId: expect.any(String), externalMovementInitiated: false,
      });
      await browserExpect(returns.getByText("Bank return recorded.", { exact: true })).toBeVisible();
      return bankReturn.reversalJournalId;
    }
    const distributionReturnId = await recordReturn("rent_distribution", payment.journalId, distributedStatement.rows[1]!.id,
      "The external landlord payment was returned by the bank.", 120_000);
    await expect(seedOperation("ledger.journal.reverse", { expectedRevision: await ledgerRevision(), journalId: distributionReturnId,
      reason: "Attempt to undo an evidenced bank return without another bank movement." }, "browser-block-bank-return-reversal"))
      .rejects.toThrow(/recorded bank return cannot be undone without separate bank evidence/u);
    await recordReturn("rent_receipt", receipt.journalId, distributedStatement.rows[2]!.id,
      "The tenant receipt was returned after month end.", 200_000);

    const closing = await openOfficePanel(context, primaryAgency, "#properties/tenancies");
    await closing.getByText("Reconcile a client bank account", { exact: true }).click();
    await closing.getByLabel("Reviewed statement period").selectOption(distributedStatement.importId);
    const laterClose = await waitForOperation(closing, "ledger.reconciliation.create",
      () => closing.getByRole("button", { name: "Calculate reconciliation" }).click());
    expect(laterClose.status(), await laterClose.text()).toBe(200);
    const correctedReconciliation = (await laterClose.json() as { result: { reconciliationId: string; complete: boolean } }).result;
    expect(correctedReconciliation).toMatchObject({ reconciliationId: expect.any(String), complete: true });
    await closing.page().close();
    expect(await seedOperation("ledger.matter.balance", { matterId })).toMatchObject({ balanceCents: 1_000_000 });

    await page.getByText("Release a landlord statement", { exact: true }).click();
    await page.getByText("Release a landlord statement", { exact: true }).click();
    const statementWorkspace = page.getByText("Release a landlord statement", { exact: true }).locator("..");
    await statementWorkspace.getByRole("button", { name: /^Open landlord-statement-/u }).first().click();
    await statementWorkspace.getByRole("button", { name: "Prepare a correction from this version" }).click();
    await statementWorkspace.getByLabel("Later completed reconciliation").selectOption(correctedReconciliation.reconciliationId);
    await statementWorkspace.getByRole("checkbox", { name: /sole landlord ownership/u }).check();
    const correctedPreviewResponse = await waitForOperation(page, "landlord_statement.preview",
      () => statementWorkspace.getByRole("button", { name: "Preview linked correction" }).click());
    expect(correctedPreviewResponse.status(), await correctedPreviewResponse.text()).toBe(200);
    const correctedPreview = statementWorkspace.getByRole("heading", { name: "Correction preview" }).locator("..");
    await browserExpect(statementValue(correctedPreview, "Rent received and allocated")).toHaveText("€0.00");
    await browserExpect(statementValue(correctedPreview, "Protected tenancy deposit")).toHaveText("€0.00");
    await browserExpect(statementValue(correctedPreview, "Rent paid externally to landlord")).toHaveText("€0.00");
    await browserExpect(statementValue(correctedPreview, "Rent still distributable")).toHaveText("€0.00");
    await browserExpect(statementValue(correctedPreview, "Client-level closing balance")).toHaveText("€10,000.00");
    const correctedReleaseResponse = await waitForOperation(page, "landlord_statement.correction.release",
      () => statementWorkspace.getByRole("button", { name: "Release linked correction" }).click());
    expect(correctedReleaseResponse.status(), await correctedReleaseResponse.text()).toBe(200);
    const correctedRelease = (await correctedReleaseResponse.json() as { result: {
      document: { id: string; filename: string }; statement: { totals: Record<string, number> };
    } }).result;
    expect(correctedRelease.statement.totals)
      .toMatchObject({ netRentAllocatedCents: 0, protectedDepositBalanceCents: 0,
        netRentDistributedCents: 0, distributableRentCents: 0, closingBalanceCents: 1_000_000 });
    const screenshots = process.env["DSH_QUALIFICATION_SCREENSHOTS"];
    if (screenshots) await mkdir(screenshots, { recursive: true });
    for (const [label, released, closingBalance] of [
      ["original", originalRelease, "€12,000.00"], ["corrected", correctedRelease, "€10,000.00"],
    ] as const) {
      const read = await waitForOperation(page, "landlord_statement.get", () =>
        statementWorkspace.getByRole("button", { name: `Open ${released.document.filename}`, exact: true }).click());
      expect(read.status(), await read.text()).toBe(200);
      expect((await read.json() as { result: unknown }).result).toMatchObject({
        document: { id: released.document.id }, statement: { totals: released.statement.totals },
      });
      const version = statementWorkspace.getByRole("heading", { name: "Released statement version" }).locator("..");
      await browserExpect(statementValue(version, "Client-level closing balance")).toHaveText(closingBalance);
      const reproduced = await waitForOperation(page, "landlord_statement.export", () =>
        version.getByRole("button", { name: "Reproduce PDF and CSV" }).click());
      expect(reproduced.status(), await reproduced.text()).toBe(200);
      const [pdfDownload] = await Promise.all([page.page().waitForEvent("download"),
        version.getByRole("button", { name: "Download frozen PDF" }).click()]);
      expect((await readFile((await pdfDownload.path())!)).toString("ascii", 0, 8)).toBe("%PDF-1.4");
      const [csvDownload] = await Promise.all([page.page().waitForEvent("download"),
        version.getByRole("button", { name: "Download frozen CSV" }).click()]);
      expect(await readFile((await csvDownload.path())!, "utf8")).toContain(released.document.id);
      if (screenshots) await version.screenshot({ path: join(screenshots, `landlord-statement-${label}.png`) });
    }
  } finally {
    await context.close();
  }
}
